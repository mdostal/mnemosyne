"""Offline, isolated experiment. No calls to the live service."""

import argparse
import json
import math
import tempfile
from pathlib import Path
from statistics import mean
from time import perf_counter_ns, process_time_ns

import yaml

from mnemosyne.backends import ARMS, Memory, Router

K = 3
HERE = Path(__file__).parent


def write_fact(root, i, scope, row, version):
    key, text, answer, entity, relation = row
    meta = {
        "key": key,
        "scope": scope,
        "version": version,
        "answer": answer,
        "entity": entity,
        "relation": relation,
    }
    (root / f"{i:06}.md").write_text(
        "---\n" + yaml.safe_dump(meta) + "---\n" + text + "\n", encoding="utf8"
    )
    return dict(meta, text=text)


def percentiles(values):
    ordered = sorted(values)
    return [
        round(ordered[math.ceil(p * len(values)) - 1] / 1e6, 4)
        for p in (0.5, 0.95, 0.99)
    ]


def quality(response, answer, expected):
    hits = set(response.sources)
    overlap = len(hits & expected)
    return {
        "correct": response.answer == answer,
        "hallucination": response.answer is not None and response.answer != answer,
        "recall": overlap / len(expected) if expected else float(not hits),
        "precision": overlap / len(hits) if hits else float(not expected),
        "cited": hits == expected,
    }


def measure(scope, fixture, arm, args):
    router = Router({scope: [arm]})
    rows = fixture["facts"]
    gold = {key: answer for key, _, answer, _, _ in rows}
    if len(gold) != len(rows):
        raise ValueError("ambiguous fact keys")
    queries = []
    for query, answer, keys, *flags in fixture["queries"]:
        if (
            flags not in ([], ["hard"])
            or not keys
            or gold[keys[0]] != answer
            or not set(keys) <= gold.keys()
        ):
            raise ValueError("invalid gold query")
        queries.append((query, answer, {f"{key}@1" for key in keys}, bool(flags)))
    for negative in fixture.get("negatives", []):
        queries.append((negative, None, set(), False))
    key, new, probe, *flags = fixture["update"]
    if new == gold[key]:
        raise ValueError("update must change answer")
    original = next(row for row in rows if row[0] == key)
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        facts = [write_fact(root, i, scope, row, 1) for i, row in enumerate(rows)]
        # Test actual ingestion of a foreign record with unique key and answer.
        canary = dict(
            facts[0], scope=scope + "/foreign", key="foreign", answer="forbidden"
        )
        try:
            with Memory(arm, scope, [*facts, canary]):
                isolated = False
        except ValueError as error:
            if "foreign scope" not in str(error):
                raise
            isolated = True
        # Exclude first imports from amortized build and warm all arms equally.
        with router.open(scope, "bench", root):
            pass
        start = process_time_ns()
        memory = router.open(scope, "bench", root)
        build = process_time_ns() - start
        recall = []
        end = []
        scores = []
        rules = []
        with memory:
            memory.ask(queries[0][0])
            before = memory.ask(probe).answer == gold[key]
            query_cpu = 0
            for _ in range(args.repeat):
                for q, answer, expected, hard in queries:
                    cpu = process_time_ns()
                    t = perf_counter_ns()
                    result = memory.ask(q, K)
                    end.append(perf_counter_ns() - t)
                    query_cpu += process_time_ns() - cpu
                    recall.append(result.recall_ns)
                    score = quality(result, answer, expected)
                    if not expected:
                        score = {
                            k: v
                            for k, v in score.items()
                            if k in ("correct", "hallucination")
                        }
                    scores.append(score)
                    if hard:
                        rules.append(score["correct"])
            query_cpu /= len(scores)
        start = perf_counter_ns()
        cpu = process_time_ns()
        write_fact(root, len(rows), scope, [key, original[1], new, *original[3:]], 2)
        with router.open(scope, "bench", root) as updated:
            response = updated.ask(probe)
        update_cpu = process_time_ns() - cpu
        elapsed = perf_counter_ns() - start
        fresh = (
            response.answer == new
            and (arm == "D" or f"{key}@2" in response.sources)
            and f"{key}@1" not in response.sources
        )
        if flags:
            rules.append(fresh)
        costs = [
            v / 3.6e12 * args.cpu_hour
            for v in (
                query_cpu * 1000,
                build * 1000 / args.lifetime,
                update_cpu * args.updates,
            )
        ]
        return dict(
            scope=scope,
            arm=arm,
            n=len(scores),
            recall_ms=percentiles(recall),
            answer_ms=percentiles(end),
            **{name: mean(s[name] for s in scores if name in s) for name in scores[0]},
            rules=mean(rules) if rules else None,
            isolated=isolated,
            before=before,
            fresh=fresh,
            update_ms=elapsed / 1e6,
            update_cpu_ms=update_cpu / 1e6,
            build_cpu_ms=build / 1e6,
            cost_query=costs[0],
            cost_build=costs[1],
            cost_update=costs[2],
            cost_tokens=0,
            cost=sum(costs),
        )


def winner(rows):
    eligible = [
        r
        for r in rows
        if r["isolated"]
        and r["rules"] in (None, 1)
        and r["before"]
        and r["fresh"]
        and r["cited"] > 0
    ]
    return min(
        eligible,
        key=lambda r: (
            -r["correct"],
            -r["cited"],
            -r["recall"],
            -r["precision"],
            r["cost"],
            r["answer_ms"][1],
        ),
        default=None,
    )


def report(groups, args, kind):
    print(f"# {kind} memory benchmark\n")
    print(
        f"Each prompt ran {args.repeat} times. Times in ms, nearest-rank p50/p95/p99. Negatives count only for accuracy and wrong answers. R and P use up to {K} returned sources. Wrong counts incorrect nonempty answers. Cite requires exact revision sets. D has no sources. Iso tests foreign input rejection. Refresh shows correct answer before/after, wall and CPU ms."
    )
    print(
        f"\nIllustrative USD per 1,000 at ${args.cpu_hour}/CPU-hour, build over {args.lifetime} requests and {args.updates} changes per 1,000. Columns split query, build (including training), update and total. No paid tokens. Excludes idle capacity, storage and network."
    )
    print(
        "\nA needs files, B adds local Qdrant and BM25, C builds an in-process entity graph. D retrains a neural answer classifier per snapshot. Hybrids add that training to retrieval. Rank by accuracy, exact sources, recall, precision, cost and p95 after requiring perfect measured rules, isolation, both refresh probes and some exact provenance. These are experimental candidates only."
    )
    for scope, rows in groups.items():
        choice = winner(rows)
        print(f"\n## {scope}\n")
        print(f"Candidate **{choice['arm']}**" if choice else "No eligible arm.")
        print(f"\n{rows[0]['n']} timed answers per arm.\n")
        print(
            "|Arm|Recall ms|Answer ms|R|P|Correct|Hard|Wrong|Cite|Iso|Refresh|Query $|Build $|Update $|Total $|"
        )
        print("|" + "---|" * 15)
        for r in rows:

            def times(name, r=r):
                return "/".join(map(str, r[name]))

            def pct(name, r=r):
                return "-" if r[name] is None else f"{r[name]:.1%}"

            metrics = [
                pct(n)
                for n in (
                    "recall",
                    "precision",
                    "correct",
                    "rules",
                    "hallucination",
                    "cited",
                    "isolated",
                )
            ]
            change = f"{int(r['before'])}/{int(r['fresh'])} {r['update_ms']:.2f}/{r['update_cpu_ms']:.2f}"
            costs = [
                f"{r[n]:.3g}"
                for n in ("cost_query", "cost_build", "cost_update", "cost")
            ]
            print(
                "|"
                + "|".join(
                    [
                        r["arm"],
                        times("recall_ms"),
                        times("answer_ms"),
                        *metrics,
                        change,
                        *costs,
                    ]
                )
                + "|"
            )


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--suite", type=Path, default=HERE / "synthetic.yaml")
    parser.add_argument("--repeat", type=int, default=40)
    parser.add_argument("--cpu-hour", type=float, default=0.1)
    parser.add_argument("--updates", type=int, default=1)
    parser.add_argument("--lifetime", type=int, default=10000)
    parser.add_argument("--json", type=Path)
    args = parser.parse_args()
    if min(args.repeat, args.lifetime) < 1 or min(args.updates, args.cpu_hour) < 0:
        parser.error("invalid volume or rate")
    suite = yaml.safe_load(args.suite.read_text())
    if suite["kind"] == "anonymized" and not suite.get("provenance"):
        parser.error("supply provenance")
    groups = {
        scope: [measure(scope, data, arm, args) for arm in ARMS]
        for scope, data in suite["layers"].items()
    }
    if args.json:
        args.json.write_text(json.dumps(groups, indent=2))
    report(groups, args, suite["kind"])
