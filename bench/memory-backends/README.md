# Domain recall experiments

Run from the repository root in a dedicated Python 3.11 environment. Keep this environment separate from onboarding and the Node suite. Installing qdrant-client changes the client selected by `mnemosyne/inventory/qdrant_inventory.py` and can break `onboard --create` with a vector dimension validation error. Run the router in a separate worker if the application also onboards collections.

```sh
python -m pip install -r bench/memory-backends/requirements.txt
export PYTHONPATH=. OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 PYTHONHASHSEED=0
python -m unittest discover -s bench/memory-backends
python bench/memory-backends/run.py --json results.json > report.md
```

[Sample scorecard](scorecard.md) was measured on a shared Linux x86-64 runner. Six tiny snapshots have 25 facts and 28 distinct prompts including six foreign-layer negatives. Repetition estimates timing noise only. The sample favors exact word matches. A is the cheapest candidate on five layers. On warm introductions, C supplies both edges for each two-hop answer, raising source recall from 67% to 100%. A guessed the same contacts correctly. The standalone learned model cannot supply evidence. Keep calendar policy enforcement in authoritative application code regardless of observed rule accuracy.

## What runs

* A loads Markdown with YAML metadata, intersects indexed postings, then uses inverse document frequency when no conjunction matches.
* B splits each body into 32-word chunks. It adds max-normalized BM25+ scores to cosine scores from embedded Qdrant, collapsing chunks by fact. B and C fit latent semantic analysis on the local corpus with up to 32 components. Tiny snapshots can retain full rank. These timings include neither hosted embeddings nor remote Qdrant.
* C starts at the nearest vector and follows directed subject–relation–object edges, choosing adjacent evidence by query similarity and avoiding revisits. The first edge gives the answer. Later edges explain the path. Use stable keys for mutually exclusive assertions. Highest revision wins before indexing and tied revisions fail closed.
* D trains a seeded one-hidden-layer neural classifier per authorized snapshot using fact text and individual terms as inputs and answer strings as classes. An empty example teaches abstention. Query labels stay outside training. This measures parametric recall of a closed vocabulary. It cannot test free-form voice quality or estimate LoRA training cost. D+A/B/C promote retrieved candidates agreeing with the prediction and abstain on empty retrieval.

Recall time includes ranking or prediction. Answer time includes local answer and citation assembly. Each update appends a revision, fully rebuilds the snapshot and probes it once. A failed refresh time is the cost of the attempt. CPU costs use process time including local indexing and training. Change assumptions via `--cpu-hour`, `--lifetime` and `--updates`. Dollar values are scenario estimates. No hosted tokens are consumed.

## Bring approved anonymized evaluations

Pass `--suite /path/to/approved.yaml` separately. Use the [synthetic schema](synthetic.yaml) with `kind: anonymized` and a nonempty `provenance` describing approval and extraction. Only supply reviewed, de-identified snapshots. Replace names, dates and identifiers consistently across prompts, facts, expected answers and paths. Do this upstream. The runner cannot establish consent or anonymize free text. Keep traces and reports outside git. No production traces are bundled.

Each app/layer maps to facts [stable key, searchable text, answer/object, entity, relation], held-out queries [prompt, expected answer, ordered evidence keys, optional hard], optional negatives requiring abstention and one update [key, replacement answer, probe, optional hard]. Quote scalar strings. The first evidence key supplies the answer. Keep the query split separate from training text. Use new, untouched prompts to validate any recommendation.

## Opt-in Python client

```python
from mnemosyne.backends import Router

router = Router.load("bench/memory-backends/config.json")
with router.open("rolodex/warm-intro-paths", opaque_subject_id, authorized_dir) as memory:
    arm = memory.arm
    result = memory.ask("delta contact?")
```

Use a server-controlled config, authorized scope, trusted directory and opaque stable subject. Each JSON array assigns equal buckets via SHA-256. Pin one arm for rollback. An unknown scope raises before file reads. Reuse a snapshot across requests within the same authorization boundary and cohort. Reopen after updates. The router does no authorization. It rejects mixed scopes and never falls through to another backend. Existing JS and HTTP defaults are unchanged. No live routing is enabled by this benchmark.

Store one fact per UTF-8 Markdown file in the selected directory. For example,

```markdown
---
scope: rolodex/warm-intro-paths
key: second
version: 1
entity: owner
relation: knows
answer: sam
---
delta introduction contact
```

The result cites `second@1` within this scope. Keep the source versions available for audit.
