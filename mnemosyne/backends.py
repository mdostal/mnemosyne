"""Opt-in, read-only domain memory experiments. One authorized snapshot per instance."""

import hashlib
import json
import re
from collections import defaultdict
from dataclasses import dataclass
from pathlib import Path
from time import perf_counter_ns

import yaml

ARMS = ("A", "B", "C", "D", "D+A", "D+B", "D+C")


class Router:
    def __init__(self, routes):
        self.routes = {}
        for scope, arms in routes.items():
            if (
                not isinstance(arms, list)
                or not arms
                or any(a not in ARMS for a in arms)
            ):
                raise ValueError(f"invalid experiment for {scope}")
            self.routes[scope] = tuple(arms)

    @classmethod
    def load(cls, path):
        return cls(json.loads(Path(path).read_text())["memoryBackends"])

    def choose(self, scope, subject):
        arms = self.routes[scope]
        digest = hashlib.sha256(json.dumps([scope, subject]).encode()).digest()
        return arms[int.from_bytes(digest, "big") % len(arms)]

    def open(self, scope, subject, directory):
        return Memory(self.choose(scope, subject), scope, read_files(directory))


def read_files(directory):
    for path in sorted(Path(directory).glob("*.md")):
        start, meta, body = path.read_text(encoding="utf8").split("---\n", 2)
        if start:
            raise ValueError("missing frontmatter")
        yield dict(yaml.safe_load(meta), text=body.strip())


def current(scope, rows):
    latest = {}
    seen = set()
    for row in rows:
        key, version = row["key"], row["version"]
        if row["scope"] != scope or type(version) != int or (key, version) in seen:
            raise ValueError("foreign scope or conflicting revision")
        if not all(
            isinstance(row[field], str) and row[field].strip()
            for field in ("key", "answer", "text", "entity", "relation")
        ) or not words(row["text"]):
            raise ValueError("invalid fact")
        seen.add((key, version))
        if key not in latest or latest[key]["version"] < version:
            latest[key] = dict(row, source=f"{key}@{version}")
    if not latest:
        raise ValueError("empty snapshot")
    return list(latest.values())


def words(text):
    return re.findall(r"\w+", text.casefold())


class Files:
    def __init__(self, rows):
        self.postings = defaultdict(set)
        for i, row in enumerate(rows):
            for token in words(row["text"]):
                self.postings[token].add(i)

    def search(self, q, k):
        scores = defaultdict(float)
        matched = []
        for token in sorted(set(words(q))):
            ids = self.postings.get(token, ())
            if ids:
                matched.append(ids)
            for i in ids:
                scores[i] += 1 / len(ids)
        exact = set.intersection(*matched) if matched else set()
        return sorted(exact or scores, key=lambda i: (-scores[i], i))[:k]


class Vectors:
    def __init__(self, rows, graph):
        from sklearn.decomposition import TruncatedSVD
        from sklearn.feature_extraction.text import TfidfVectorizer
        from sklearn.preprocessing import normalize

        self.edges = defaultdict(list)
        self.rows = rows
        self.db = None
        chunks = []
        self.parents = []
        for i, row in enumerate(rows):
            self.edges[row["entity"]].append((row["relation"], row["answer"], i))
            tokens = words(row["text"])
            for offset in range(0, len(tokens), 32):
                chunks.append(tokens[offset : offset + 32])
                self.parents.append(i)
        self.encoder = TfidfVectorizer(token_pattern=r"(?u)\b\w+\b")
        matrix = self.encoder.fit_transform([" ".join(c) for c in chunks])
        self.svd = None
        if min(matrix.shape) > 2:
            self.svd = TruncatedSVD(
                n_components=min(32, min(matrix.shape)), random_state=42
            )
            self.vectors = normalize(self.svd.fit_transform(matrix))
        else:
            self.vectors = matrix.toarray()
        if not graph:
            from qdrant_client import QdrantClient, models
            from rank_bm25 import BM25Plus

            self.bm = BM25Plus(chunks, delta=0)
            self.db = QdrantClient(":memory:")
            self.db.create_collection(
                "chunks",
                vectors_config=models.VectorParams(
                    size=self.vectors.shape[1], distance=models.Distance.COSINE
                ),
            )
            self.db.upsert(
                "chunks",
                [
                    models.PointStruct(id=i, vector=v.tolist())
                    for i, v in enumerate(self.vectors)
                ],
            )

    def search(self, q, k):
        import numpy as np

        x = self.encoder.transform([" ".join(words(q))])
        if not x.nnz:
            return []
        v = self.svd.transform(x)[0] if self.svd else x.toarray()[0]
        if self.db:
            points = self.db.query_points(
                "chunks", query=v.tolist(), limit=len(self.parents)
            ).points
            scores = self.bm.get_scores(words(q))
            scores /= max(float(scores.max()), 1e-9)
            for p in points:
                scores[p.id] += p.score
            return list(
                dict.fromkeys(
                    self.parents[i] for i in np.argsort(-scores) if scores[i] > 1e-6
                )
            )[:k]
        scores = self.vectors @ v
        if scores.max() <= 1e-6:
            return []
        seed = self.parents[int(scores.argmax())]
        result = [seed]
        # Follow directed entity references only, preferring relevant outgoing edges.
        while len(result) < k:
            outgoing = self.edges.get(self.rows[result[-1]]["answer"], [])
            candidates = [i for rel, _, i in outgoing if i not in result and rel]
            if not candidates:
                break
            result.append(
                max(
                    candidates,
                    key=lambda i: max(
                        scores[j]
                        for j, parent in enumerate(self.parents)
                        if parent == i
                    ),
                )
            )
        return result


class Model:
    """Closed-set question answering. Only fitted weights and answer vocabulary at inference."""

    def __init__(self, rows):
        from sklearn.feature_extraction.text import TfidfVectorizer
        from sklearn.neural_network import MLPClassifier

        self.encoder = TfidfVectorizer(token_pattern=r"(?u)\b\w+\b")
        examples = [(r["text"], r["answer"]) for r in rows]
        examples.extend(
            (token, r["answer"]) for r in rows for token in words(r["text"])
        )
        examples.append(("", ""))
        texts, labels = zip(*examples)
        self.net = MLPClassifier(
            hidden_layer_sizes=(32,), solver="lbfgs", max_iter=500, random_state=42
        )
        self.net.fit(self.encoder.fit_transform(texts), labels)

    def predict(self, q):
        return self.net.predict(self.encoder.transform([q]))[0] or None


@dataclass(frozen=True)
class Response:
    answer: str | None
    sources: tuple
    recall_ns: int


class Memory:
    def __init__(self, arm, scope, rows):
        if arm not in ARMS:
            raise ValueError(arm)
        self.arm = arm
        data = current(scope, rows)
        self.model = Model(data) if arm.startswith("D") else None
        self.rows = [] if arm == "D" else data
        backend = arm[-1]
        self.index = None
        if backend == "A":
            self.index = Files(data)
        if backend in ("B", "C"):
            self.index = Vectors(data, backend == "C")

    def ask(self, q, k=3):
        start = perf_counter_ns()
        if k < 1:
            raise ValueError("positive k required")
        prediction = self.model.predict(q) if self.model else None
        hits = [self.rows[i] for i in self.index.search(q, k)] if self.index else []
        if prediction and hits:
            hits.sort(key=lambda r: r["answer"] != prediction)
        elapsed = perf_counter_ns() - start
        answer = hits[0]["answer"] if hits else prediction if not self.index else None
        return Response(answer, tuple(r["source"] for r in hits), elapsed)

    def __enter__(self):
        return self

    def __exit__(self, *args):
        if isinstance(self.index, Vectors) and self.index.db:
            self.index.db.close()
