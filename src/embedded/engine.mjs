// embedded/engine.mjs — PANT-2175 (mnemosyne#45): recall / grep / index /
// health over the embedded store, in the same shapes src/engine.mjs returns
// for the swarm-memory backend, so the HTTP routes, /search, the MCP tools
// and the status/ref decoration downstream work unchanged.
//
// Recall is hybrid: BM25 (SQLite FTS5) and cosine similarity over the
// instance's own embeddings, fused with Reciprocal Rank Fusion
// (score = sum 1 / (RRF_K + rank)). With no embedding provider configured it
// is BM25-only and says so in `retrieval`; with a provider that fails it
// still answers from BM25 and flags `retrieval.degraded` (loud failure).

import { readFile } from "node:fs/promises";
import { readConfig, resolveEmbeddingConfig, resolveMinScore, vectorsDir } from "./config.mjs";
import { createEmbedder, embeddingUnavailableReason } from "./embedding.mjs";
import { REBUILD_PREFIX, chunkText, fromBlob, openStore, sha256, wordCoverage } from "./store.mjs";

const RRF_K = 60;
const CANDIDATE_FACTOR = 4;
const BACKFILL_LIMIT = Number(process.env.MNEMOSYNE_EMBEDDED_BACKFILL_LIMIT || 256);
const HEADER_RE = /^<!--[\s\S]*?-->\s*/;
// mn-01: remember() writes ` link=<uri-encoded link>` into a note's header
// when the note was saved by link; reindex reads it back from the file.
const LINK_HEADER_RE = /^<!--[^\n]*?\slink=(\S+)[^\n]*?-->/;

/** The link a note file was saved under (from its header), or null. */
export function linkFromNoteText(text) {
  const m = LINK_HEADER_RE.exec(String(text));
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return null;
  }
}

// mn-03: ` writer=<uri-encoded name>` in the header names who saved the note.
const WRITER_HEADER_RE = /^<!--[^\n]*?\swriter=(\S+)[^\n]*?-->/;

/** The writer a note file was saved by (from its header), or null. */
export function writerFromNoteText(text) {
  const m = WRITER_HEADER_RE.exec(String(text));
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return null;
  }
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

export function store() {
  return openStore(vectorsDir());
}

/** Embedding settings + embedder, resolved per call so env/config edits apply without a restart. */
export function embeddingState() {
  const cfg = resolveEmbeddingConfig();
  const reason = embeddingUnavailableReason(cfg);
  return { cfg, reason, embedder: reason ? null : createEmbedder(cfg) };
}

// The text an embedder sees: remember()'s provenance header comment is
// bookkeeping, not meaning, so it is left out of the vector (it stays in the
// stored text, where the status filter and grep can see it).
export function embeddable(text) {
  return String(text).replace(HEADER_RE, "").trim() || String(text);
}

/** scopeMap() for the embedded backend: the instance's config.toml, read directly (no swarm-memory). */
export function scopeMap() {
  const cfg = readConfig() || {};
  const { cfg: emb, reason } = embeddingState();
  const scopes = cfg.scopes && typeof cfg.scopes === "object" ? { ...cfg.scopes } : {};
  if (!Object.keys(scopes).length) scopes.personal = `${process.env.MNEMOSYNE_COLLECTION_PREFIX || ""}personal`;
  const defaultScope = typeof cfg.default_scope === "string" ? cfg.default_scope : Object.keys(scopes)[0];
  return {
    qdrant_url: null,
    embedder: reason ? null : `${emb.provider}:${emb.model}`,
    scopes,
    ladder: cfg.ladder && typeof cfg.ladder === "object" ? cfg.ladder : {},
    default_scope: defaultScope,
    fallback_collection: typeof cfg.fallback_collection === "string" ? cfg.fallback_collection : scopes[defaultScope],
    vector_backend: "embedded",
  };
}

function resolveSearchScopes(m, scope, escalate) {
  const useScope = scope || m.default_scope;
  if (!m.scopes[useScope]) {
    throw httpError(400, `unknown scope '${useScope}'. known: ${Object.keys(m.scopes).join(", ")}`);
  }
  const names = [useScope];
  if (escalate) {
    const ladder = Array.isArray(m.ladder[useScope]) ? m.ladder[useScope] : [];
    for (const s of ladder) if (m.scopes[s] && !names.includes(s)) names.push(s);
  }
  return names.map((s) => ({ scope: s, collection: m.scopes[s] }));
}

// Embeds chunks that have no vector from the current embedder yet: notes
// written while no provider was configured (or the provider was down), or
// indexed under a different model. Bounded per call so one recall never
// stalls on a large backlog. Errors propagate to the caller's degraded path.
async function backfill(s, collections, embedder) {
  const missing = s.missingEmbeddings(collections, embedder.id, BACKFILL_LIMIT);
  if (!missing.length) return 0;
  const vectors = await embedder.embed(missing.map((r) => embeddable(r.text)));
  s.setEmbeddings(
    missing.map((r, i) => ({ id: r.id, embedding: vectors[i] })),
    embedder.id
  );
  return missing.length;
}

export function toHit(row, extra, s, radius) {
  const hit = {
    ...(row.link ? { link: row.link } : {}),
    // mn-03: `source` was null in hits (2026-12-26 trial); it is the link
    // when the note was saved by one, otherwise the file it came from.
    source: row.link || row.source,
    ...(row.writer ? { writer: row.writer } : {}),
    full_path: row.source,
    location: row.start_line != null ? `${row.source}:${row.start_line}-${row.end_line}` : row.source,
    chunk_index: row.chunk_index,
    chunk_span: row.start_line != null ? [row.start_line, row.end_line] : undefined,
    text: row.text,
    score: extra.score,
    match_type: extra.match_type,
    provenance: {
      layer: "vector",
      backend: "embedded",
      indexed_at: row.indexed_at,
      content_sha256: row.content_sha256,
      embed_model: row.embed_model || null,
      retrieved_at: new Date().toISOString(),
      ...extra.provenance,
    },
  };
  if (hit.chunk_span === undefined) delete hit.chunk_span;
  if (radius > 0) {
    const around = s.neighbours(row.collection, row.source, row.chunk_index, radius);
    hit.context_before = around.filter((n) => n.chunk_index < row.chunk_index).map((n) => n.text);
    hit.context_after = around.filter((n) => n.chunk_index > row.chunk_index).map((n) => n.text);
  }
  return hit;
}

/**
 * Ranks chunks of `collections` for `q`: BM25 word hits, plus cosine meaning
 * hits when `queryVec` is given, fused with RRF. With `minScore`, a meaning
 * hit needs that cosine similarity and a word hit needs that share of the
 * query's words (wordCoverage), so min_score covers both sides (mn-03).
 * `words: false` drops the word side; `queryVec: null` drops the meaning side.
 * Returns the top k as [{row, score, vector_rank?, lexical_rank?, similarity?, bm25?, word_score}].
 */
export function rankChunks(s, collections, q, { k, minScore = null, queryVec = null, embedderId = null, words = true }) {
  let lexical = words ? s.lexicalSearch(collections, q, k * CANDIDATE_FACTOR) : [];
  const lexRows = new Map(s.getChunks(lexical.map((l) => l.id)).map((r) => [r.id, r]));
  const coverage = new Map(lexical.map((l) => [l.id, wordCoverage(q, embeddable(lexRows.get(l.id)?.text ?? ""))]));
  if (minScore != null) lexical = lexical.filter((l) => coverage.get(l.id) >= minScore);
  let vector = queryVec ? s.vectorSearch(collections, queryVec, embedderId, k * CANDIDATE_FACTOR) : [];
  if (minScore != null) vector = vector.filter((v) => v.similarity >= minScore);

  const fused = new Map();
  const entry = (id) => {
    let e = fused.get(id);
    if (!e) fused.set(id, (e = { id, score: 0 }));
    return e;
  };
  vector.forEach((v, i) => {
    const e = entry(v.id);
    e.score += 1 / (RRF_K + i + 1);
    e.vector_rank = i + 1;
    e.similarity = v.similarity;
  });
  lexical.forEach((l, i) => {
    const e = entry(l.id);
    e.score += 1 / (RRF_K + i + 1);
    e.lexical_rank = i + 1;
    e.bm25 = -l.bm25;
  });
  const top = [...fused.values()].sort((a, b) => b.score - a.score).slice(0, k);
  const rows = new Map(s.getChunks(top.map((e) => e.id)).map((r) => [r.id, r]));
  return top
    .filter((e) => rows.has(e.id))
    .map((e) => {
      const row = rows.get(e.id);
      return { ...e, row, word_score: coverage.get(e.id) ?? wordCoverage(q, embeddable(row.text)) };
    });
}

/** Embeds chunks still missing a vector in `collections` (bounded); exposed for lookup. */
export async function backfillCollections(collections, embedder) {
  return backfill(store(), collections, embedder);
}

/**
 * Hybrid recall. Returns {query, total_hits, scopes:[{scope, collection, hits}],
 * retrieval:{backend, mode, fusion, embedder, degraded, reason}}.
 */
export async function recall(query, scope, opts = {}) {
  const q = String(query ?? "").trim();
  if (!q) throw httpError(400, "query is required");
  const k = Math.max(1, Number(opts.hits) || 5);
  const radius = Math.max(0, Number(opts.radius) || 0);
  const minScore =
    opts.minScore != null && opts.minScore !== "" && Number.isFinite(Number(opts.minScore))
      ? Number(opts.minScore)
      : resolveMinScore();
  const targets = resolveSearchScopes(scopeMap(), scope, opts.escalate);
  const s = store();

  const { reason, embedder } = embeddingState();
  let queryVec = null;
  let degraded = null;
  if (embedder) {
    try {
      await backfill(
        s,
        targets.map((t) => t.collection),
        embedder
      );
      [queryVec] = await embedder.embed([q]);
    } catch (e) {
      degraded = `embedding provider ${embedder.id} failed, answered lexical-only: ${e.message}`;
      console.error(`[mnemosyne] ERROR recall: embedded vector search degraded: ${e.message}`);
    }
  }

  const scopes = [];
  for (const t of targets) {
    const ranked = rankChunks(s, [t.collection], q, { k, minScore, queryVec, embedderId: embedder?.id });
    const hits = ranked.map((e) => {
      const matchType = e.vector_rank && e.lexical_rank ? "hybrid" : e.vector_rank ? "semantic" : "keyword";
      return toHit(
        e.row,
        {
          score: Number(e.score.toFixed(6)),
          match_type: matchType,
          provenance: {
            fusion: "rrf",
            vector_rank: e.vector_rank ?? null,
            lexical_rank: e.lexical_rank ?? null,
            similarity: e.similarity != null ? Number(e.similarity.toFixed(6)) : null,
            bm25: e.bm25 != null ? Number(e.bm25.toFixed(6)) : null,
            word_score: e.word_score != null ? Number(e.word_score.toFixed(6)) : null,
            ...(degraded ? { degraded: true } : {}),
          },
        },
        s,
        radius
      );
    });
    scopes.push({ scope: t.scope, collection: t.collection, hits });
  }

  return {
    query: String(query),
    total_hits: scopes.reduce((n, sc) => n + sc.hits.length, 0),
    scopes,
    retrieval: {
      backend: "embedded",
      mode: queryVec ? "hybrid" : "lexical",
      fusion: queryVec ? "rrf" : null,
      embedder: embedder ? embedder.id : null,
      degraded: Boolean(degraded),
      reason: degraded || reason || null,
    },
  };
}

/** Exact substring scan (the embedded twin of `swarm-memory grep`): same shape as engine.grep(). */
export async function grep(query, scope, opts = {}) {
  const q = String(query ?? "").trim();
  if (!q) throw httpError(400, "query is required");
  const k = Math.max(1, Number(opts.hits) || 5);
  const radius = Math.max(0, Number(opts.radius) || 0);
  const targets = resolveSearchScopes(scopeMap(), scope, opts.escalate);
  const s = store();
  const scopesArr = targets.map((t) => {
    const rows = s.getChunks(s.substringSearch([t.collection], q, k).map((r) => r.id));
    const hits = rows.map((row) => {
      const hit = toHit(row, { score: 1, match_type: "keyword", provenance: {} }, s, radius);
      hit.provenance.layer = "file";
      return hit;
    });
    return { scope: t.scope, collection: t.collection, hits };
  });
  return {
    query: String(query),
    total_hits: scopesArr.reduce((n, sc) => n + sc.hits.length, 0),
    scopes: scopesArr,
    match_mode: "keyword",
  };
}

/**
 * Indexes files into a collection. Unchanged chunks keep their vectors; new
 * or changed ones are embedded when a provider is configured. An embedding
 * failure still stores the text (lexically searchable, backfilled later) and
 * is counted in embed_failures. With prune (the default) a file's stale tail
 * chunks are dropped, scoped to that one file, like `swarm-memory index`.
 */
export async function indexFiles(collection, files, { prune = true, reuseFrom = null } = {}) {
  if (!collection || !String(collection).trim()) throw httpError(400, "collection is required");
  const s = store();
  const { embedder } = embeddingState();
  let chunksUpserted = 0;
  let embedFailures = 0;
  let filesIndexed = 0;
  const errors = [];
  for (const file of files) {
    let text;
    try {
      text = await readFile(file, "utf8");
    } catch (e) {
      errors.push({ file, error: e.message });
      continue;
    }
    const chunks = chunkText(text);
    if (embedder && chunks.length && reuseFrom) {
      // A rebuild copy starts empty: take the live copy's vector for every
      // chunk whose text and model are unchanged instead of embedding again.
      const live = s.existingEmbeddings(String(reuseFrom), file);
      chunks.forEach((c, i) => {
        const row = live.get(i);
        if (row && row.content_sha256 === sha256(c.text) && row.embed_model === embedder.id) c.embedding = fromBlob(row.embedding);
      });
    }
    if (embedder && chunks.length) {
      const existing = s.existingChunks(String(collection), file);
      const need = chunks
        .map((c, i) => ({ c, i }))
        .filter(({ c, i }) => {
          if (c.embedding) return false;
          const row = existing.get(i);
          return !row || row.content_sha256 !== sha256(c.text) || row.embed_model !== embedder.id;
        });
      if (need.length) {
        try {
          const vectors = await embedder.embed(need.map(({ c }) => embeddable(c.text)));
          need.forEach(({ c }, j) => (c.embedding = vectors[j]));
        } catch (e) {
          embedFailures += need.length;
          need.forEach(({ c }) => (c.embedding = null));
          console.error(`[mnemosyne] ERROR index: embedding failed for ${file}, stored lexical-only: ${e.message}`);
        }
      }
    }
    chunksUpserted += s.writeSource(String(collection), file, chunks, {
      embedModel: embedder?.id ?? null,
      prune,
      link: linkFromNoteText(text),
      writer: writerFromNoteText(text),
    });
    filesIndexed += 1;
  }
  const total = s.stats().find((c) => c.collection === String(collection));
  return {
    collection: String(collection),
    files_indexed: filesIndexed,
    chunks_upserted: chunksUpserted,
    embed_failures: embedFailures,
    total_points: total ? total.chunks : 0,
    errors,
  };
}

/**
 * mn-05 (mnemosyne#101): a safe rebuild. Fills a fresh copy of the
 * collection (`~rebuild~<collection>`) from `files`, checks its count of
 * sources against `expected` (the record), and only then swaps it in, in one
 * transaction. The live copy answers until the swap, and a rebuild stopped
 * half way (crash, kill) leaves it untouched; the leftover copy is dropped by
 * the next rebuild and is never searched or listed. A count that differs ->
 * no swap; the answer shows the difference.
 */
export async function rebuildCollection(collection, files, { expected = files.length } = {}) {
  if (!collection || !String(collection).trim()) throw httpError(400, "collection is required");
  const live = String(collection);
  const shadow = `${REBUILD_PREFIX}${live}`;
  const s = store();
  s.dropCollection(shadow);
  const res = await indexFiles(shadow, files, { prune: true, reuseFrom: live });
  const indexedSources = s.sources(shadow);
  const indexed = indexedSources.length;
  const base = {
    collection: live,
    files_indexed: res.files_indexed,
    embed_failures: res.embed_failures,
    errors: res.errors,
    expected,
    indexed,
  };
  if (indexed !== expected) {
    s.dropCollection(shadow);
    const got = new Set(indexedSources);
    const missing = files.filter((f) => !got.has(f));
    return {
      ...base,
      swapped: false,
      difference: indexed - expected,
      missing: missing.slice(0, 50),
      missing_count: missing.length,
    };
  }
  const chunks = s.swapCollection(shadow, live);
  return { ...base, swapped: true, chunks };
}

/** {names, points} for scope-health: every configured collection exists in an embedded home (created on first write). */
export async function listCollections(wanted = []) {
  const stats = store().stats();
  const points = Object.fromEntries(stats.map((c) => [c.collection, c.chunks]));
  const names = [...new Set([...stats.map((c) => c.collection), ...wanted])];
  for (const n of names) if (!(n in points)) points[n] = 0;
  return { names, points };
}

export async function health() {
  const last_check = new Date().toISOString();
  try {
    const s = store();
    const { cfg, reason } = embeddingState();
    const collections = s.stats();
    const embedding = {
      provider: cfg.provider,
      model: cfg.model,
      base_url: cfg.baseUrl,
      available: !reason,
      mode: reason ? "lexical" : "hybrid",
      ...(reason ? { reason } : {}),
    };
    const detail =
      `embedded store ${s.file}: ${collections.reduce((n, c) => n + c.chunks, 0)} chunks in ` +
      `${collections.length} collection(s); recall ${embedding.mode}` +
      (reason ? ` (${reason})` : ` via ${cfg.provider}:${cfg.model}`);
    return {
      ok: true,
      engine: "embedded",
      vector_backend: "embedded",
      detail,
      store: s.file,
      collections,
      embedding,
      drift_count: null,
      last_check,
    };
  } catch (e) {
    return { ok: false, engine: "embedded", vector_backend: "embedded", error: String(e.message || e), last_check };
  }
}
