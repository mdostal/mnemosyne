// embedded/store.mjs — PANT-2175 (mnemosyne#45): the zero-daemon local
// vector + lexical store behind MNEMOSYNE_VECTOR_BACKEND=embedded.
//
// One SQLite file, <vectors dir>/index.sqlite (better-sqlite3, already a
// dependency; no server, no extra native package). Each chunk row carries its
// text, a Float32 embedding BLOB (null until embedded) and the embedder id that
// produced it. An FTS5 table over the same text gives BM25 lexical ranking.
// Vector search is exact (brute-force cosine) over an in-memory matrix per
// collection that is rebuilt after writes: right for a personal/standalone
// corpus (tens of thousands of chunks), not meant to replace Qdrant at fleet
// scale.
//
// Collections are plain names (the instance's config.toml scope map, carrying
// its collection prefix), so scope and prefix isolation work as with Qdrant;
// and each MNEMOSYNE_HOME owns its own file, so instances never share an index.

import { mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

export const STORE_FILE = "index.sqlite";
// mn-05: a rebuild fills `~rebuild~<collection>` and swaps it in when its count checks out.
export const REBUILD_PREFIX = "~rebuild~";
const SCHEMA_VERSION = "1";
const CHUNK_TARGET_CHARS = Number(process.env.MNEMOSYNE_EMBEDDED_CHUNK_CHARS || 1500);

export function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Splits text into chunks of whole paragraphs (blank-line separated), each up
 * to ~CHUNK_TARGET_CHARS; a single oversized paragraph is split by lines.
 * Returns [{text, start_line, end_line}] with 1-based inclusive line numbers.
 */
export function chunkText(text, target = CHUNK_TARGET_CHARS) {
  const lines = String(text).replace(/\r\n/g, "\n").split("\n");
  const chunks = [];
  let buf = [];
  let bufStart = 1;
  let bufLen = 0;
  const flush = (endLine) => {
    const body = buf.join("\n").trim();
    if (body) chunks.push({ text: body, start_line: bufStart, end_line: endLine });
    buf = [];
    bufLen = 0;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    if (buf.length === 0) bufStart = lineNo;
    const paragraphBreak = line.trim() === "";
    if (bufLen > 0 && bufLen + line.length + 1 > target && (paragraphBreak || bufLen > target)) {
      flush(lineNo - 1);
      if (paragraphBreak) continue;
      bufStart = lineNo;
    }
    buf.push(line);
    bufLen += line.length + 1;
  }
  flush(lines.length);
  return chunks;
}

export function toBlob(vec) {
  const f = Float32Array.from(vec);
  return Buffer.from(f.buffer, f.byteOffset, f.byteLength);
}

export function fromBlob(buf) {
  return new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
}

export function normalize(vec) {
  let n = 0;
  for (let i = 0; i < vec.length; i++) n += vec[i] * vec[i];
  n = Math.sqrt(n) || 1;
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i++) out[i] = vec[i] / n;
  return out;
}

/** FTS5 MATCH expression: every word token quoted, OR-ed (BM25 does the ranking). */
export function ftsQuery(query) {
  const tokens = String(query).toLowerCase().match(/[\p{L}\p{N}_]+/gu) || [];
  const unique = [...new Set(tokens)].slice(0, 32);
  return unique.length ? unique.map((t) => `"${t}"`).join(" OR ") : null;
}

/** The distinct word tokens of a text, lower-cased (the same tokens ftsQuery matches on). */
export function wordTokens(text) {
  return new Set(String(text).toLowerCase().match(/[\p{L}\p{N}_]+/gu) || []);
}

/**
 * mn-03: a word hit's score in [0, 1]: the share of the query's distinct
 * words found in the text. It lets min_score cover word hits too, so one
 * word that matches by chance does not make an unrelated note a hit.
 */
export function wordCoverage(query, text) {
  const q = [...wordTokens(query)];
  if (!q.length) return 0;
  const t = wordTokens(text);
  return q.filter((w) => t.has(w)).length / q.length;
}

export class EmbeddedStore {
  constructor(dir) {
    const Database = require("better-sqlite3");
    mkdirSync(dir, { recursive: true });
    this.dir = dir;
    this.file = path.join(dir, STORE_FILE);
    this.db = new Database(this.file);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("secure_delete = ON");
    this.db.pragma("busy_timeout = 5000");
    this.migrate();
    this.generation = 0;
    this.matrixCache = new Map();
  }

  migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS chunks (
        id INTEGER PRIMARY KEY,
        collection TEXT NOT NULL,
        source TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        start_line INTEGER,
        end_line INTEGER,
        text TEXT NOT NULL,
        content_sha256 TEXT NOT NULL,
        indexed_at TEXT NOT NULL,
        embed_model TEXT,
        dim INTEGER,
        embedding BLOB,
        UNIQUE (collection, source, chunk_index)
      );
      CREATE INDEX IF NOT EXISTS chunks_collection ON chunks (collection);
      CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5 (text, content='chunks', content_rowid='id');
      CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
        INSERT INTO chunks_fts (rowid, text) VALUES (new.id, new.text);
      END;
      CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
        INSERT INTO chunks_fts (chunks_fts, rowid, text) VALUES ('delete', old.id, old.text);
      END;
      CREATE TRIGGER IF NOT EXISTS chunks_au AFTER UPDATE OF text ON chunks BEGIN
        INSERT INTO chunks_fts (chunks_fts, rowid, text) VALUES ('delete', old.id, old.text);
        INSERT INTO chunks_fts (rowid, text) VALUES (new.id, new.text);
      END;
    `);
    this.db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', ?)").run(SCHEMA_VERSION);
    // mn-01 (mnemosyne#101): a note saved by link carries that link on each
    // chunk, so a hit can name it and a delete by link finds every copy.
    const cols = this.db.prepare("PRAGMA table_info(chunks)").all().map((c) => c.name);
    if (!cols.includes("link")) this.db.exec("ALTER TABLE chunks ADD COLUMN link TEXT");
    this.db.exec("CREATE INDEX IF NOT EXISTS chunks_link ON chunks (link)");
    // mn-03: who saved the note (a plain name from the layer file), so a
    // lookup hit can say whether the owner, one of our programs or an
    // outsider wrote it.
    if (!cols.includes("writer")) this.db.exec("ALTER TABLE chunks ADD COLUMN writer TEXT");
  }

  close() {
    this.db.close();
  }

  /** {chunk_index -> {content_sha256, embed_model}} for one source in one collection. */
  existingChunks(collection, source) {
    const rows = this.db
      .prepare("SELECT chunk_index, content_sha256, embed_model FROM chunks WHERE collection = ? AND source = ?")
      .all(collection, source);
    return new Map(rows.map((r) => [r.chunk_index, r]));
  }

  /**
   * Writes one source's chunks. `chunks[i].embedding` is a vector, or
   * undefined to keep the row's current embedding when its text is unchanged
   * (null clears it). With prune, rows past the new chunk count are dropped
   * (a file that shrank); without it nothing else is touched.
   * Returns the number of chunks written.
   */
  writeSource(collection, source, chunks, { embedModel = null, prune = true, link = null, writer = null } = {}) {
    const now = new Date().toISOString();
    const select = this.db.prepare(
      "SELECT id, content_sha256, embed_model, embedding FROM chunks WHERE collection = ? AND source = ? AND chunk_index = ?"
    );
    const insert = this.db.prepare(`INSERT INTO chunks
      (collection, source, chunk_index, start_line, end_line, text, content_sha256, indexed_at, embed_model, dim, embedding, link, writer)
      VALUES (@collection, @source, @chunk_index, @start_line, @end_line, @text, @sha, @now, @model, @dim, @embedding, @link, @writer)`);
    const update = this.db.prepare(`UPDATE chunks SET start_line = @start_line, end_line = @end_line, text = @text,
      content_sha256 = @sha, indexed_at = @now, embed_model = @model, dim = @dim, embedding = @embedding, link = @link, writer = @writer WHERE id = @id`);
    const pruneStmt = this.db.prepare("DELETE FROM chunks WHERE collection = ? AND source = ? AND chunk_index >= ?");

    const tx = this.db.transaction(() => {
      chunks.forEach((c, i) => {
        const sha = sha256(c.text);
        const row = select.get(collection, source, i);
        let embedding = null;
        let model = null;
        if (c.embedding) {
          embedding = toBlob(c.embedding);
          model = embedModel;
        } else if (c.embedding === undefined && row && row.content_sha256 === sha) {
          embedding = row.embedding;
          model = row.embed_model;
        }
        const params = {
          collection,
          source,
          chunk_index: i,
          start_line: c.start_line ?? null,
          end_line: c.end_line ?? null,
          text: c.text,
          sha,
          now,
          model,
          dim: embedding ? embedding.length / 4 : null,
          embedding,
          link,
          writer,
        };
        if (row) update.run({ ...params, id: row.id });
        else insert.run(params);
      });
      if (prune) pruneStmt.run(collection, source, chunks.length);
    });
    tx();
    this.generation++;
    return chunks.length;
  }

  /**
   * Drops every chunk of `source` (in every collection, or all but
   * `exceptCollection`). Returns the number of chunks removed.
   */
  deleteSource(source, { exceptCollection = null } = {}) {
    const info =
      exceptCollection == null
        ? this.db.prepare("DELETE FROM chunks WHERE source = ?").run(source)
        : this.db.prepare("DELETE FROM chunks WHERE source = ? AND collection != ?").run(source, exceptCollection);
    if (info.changes) this.generation++;
    return info.changes;
  }

  /** Drops every chunk saved under `link`, in every collection. Returns the number removed. */
  deleteLink(link) {
    const info = this.db.prepare("DELETE FROM chunks WHERE link = ?").run(link);
    if (info.changes) this.generation++;
    return info.changes;
  }

  /**
   * PANT-4799: ensures deleted text is not left in FTS5 shadow tables, freed
   * SQLite pages, or the WAL file. With secure_delete = ON, rebuilding FTS5,
   * VACUUMing, and truncating the WAL leaves zero bytes of forgotten text on disk.
   */
  wipeDisk() {
    this.db.pragma("secure_delete = ON");
    this.db.exec("INSERT INTO chunks_fts(chunks_fts) VALUES('rebuild')");
    this.db.exec("VACUUM");
    this.db.pragma("wal_checkpoint(TRUNCATE)");
  }

  /** Chunks in `collections` without an embedding from `embedModel` (oldest first). */
  missingEmbeddings(collections, embedModel, limit = 256) {
    if (!collections.length) return [];
    const marks = collections.map(() => "?").join(",");
    return this.db
      .prepare(
        `SELECT id, text FROM chunks WHERE collection IN (${marks})
         AND (embedding IS NULL OR embed_model IS NOT ?) ORDER BY id LIMIT ?`
      )
      .all(...collections, embedModel, limit);
  }

  setEmbeddings(items, embedModel) {
    const stmt = this.db.prepare("UPDATE chunks SET embedding = ?, embed_model = ?, dim = ? WHERE id = ?");
    this.db.transaction(() => {
      for (const { id, embedding } of items) stmt.run(toBlob(embedding), embedModel, embedding.length, id);
    })();
    this.generation++;
  }

  matrix(collection, embedModel) {
    const key = `${collection}\u0000${embedModel}`;
    const cached = this.matrixCache.get(key);
    if (cached && cached.generation === this.generation) return cached;
    const rows = this.db
      .prepare("SELECT id, embedding FROM chunks WHERE collection = ? AND embed_model = ? AND embedding IS NOT NULL")
      .all(collection, embedModel);
    const entry = { generation: this.generation, ids: rows.map((r) => r.id), vecs: rows.map((r) => normalize(fromBlob(r.embedding))) };
    this.matrixCache.set(key, entry);
    return entry;
  }

  /** Top-k chunk ids by cosine similarity: [{id, similarity}]. */
  vectorSearch(collections, queryVec, embedModel, k) {
    const q = normalize(Float32Array.from(queryVec));
    const scored = [];
    for (const collection of collections) {
      const { ids, vecs } = this.matrix(collection, embedModel);
      for (let r = 0; r < ids.length; r++) {
        const v = vecs[r];
        if (v.length !== q.length) continue;
        let dot = 0;
        for (let i = 0; i < q.length; i++) dot += q[i] * v[i];
        scored.push({ id: ids[r], similarity: dot });
      }
    }
    scored.sort((a, b) => b.similarity - a.similarity);
    return scored.slice(0, k);
  }

  /** Top-k chunk ids by BM25 (FTS5): [{id, bm25}] (lower bm25 = better). */
  lexicalSearch(collections, query, k) {
    const match = ftsQuery(query);
    if (!match || !collections.length) return [];
    const marks = collections.map(() => "?").join(",");
    return this.db
      .prepare(
        `SELECT c.id AS id, bm25(chunks_fts) AS bm25 FROM chunks_fts
         JOIN chunks c ON c.id = chunks_fts.rowid
         WHERE chunks_fts MATCH ? AND c.collection IN (${marks})
         ORDER BY bm25 LIMIT ?`
      )
      .all(match, ...collections, k);
  }

  /** Exact, case-insensitive substring matches (the embedded `grep`): [{id}]. */
  substringSearch(collections, query, k) {
    if (!collections.length) return [];
    const marks = collections.map(() => "?").join(",");
    return this.db
      .prepare(
        `SELECT id FROM chunks WHERE collection IN (${marks}) AND instr(lower(text), lower(?)) > 0
         ORDER BY indexed_at DESC, source, chunk_index LIMIT ?`
      )
      .all(...collections, String(query), k);
  }

  getChunks(ids) {
    if (!ids.length) return [];
    const marks = ids.map(() => "?").join(",");
    const rows = this.db
      .prepare(
        `SELECT id, collection, source, chunk_index, start_line, end_line, text, content_sha256, indexed_at, embed_model, link, writer
         FROM chunks WHERE id IN (${marks})`
      )
      .all(...ids);
    const byId = new Map(rows.map((r) => [r.id, r]));
    return ids.map((id) => byId.get(id)).filter(Boolean);
  }

  /** Neighbouring chunk text for `radius` context (same source, chunk_index +/- radius). */
  neighbours(collection, source, chunkIndex, radius) {
    return this.db
      .prepare(
        `SELECT chunk_index, text FROM chunks WHERE collection = ? AND source = ?
         AND chunk_index BETWEEN ? AND ? AND chunk_index != ? ORDER BY chunk_index`
      )
      .all(collection, source, chunkIndex - radius, chunkIndex + radius, chunkIndex);
  }

  /** Per-collection chunk counts: [{collection, chunks, embedded, sources}]. Rebuild copies are hidden. */
  stats() {
    return this.db
      .prepare(
        `SELECT collection, COUNT(*) AS chunks, COUNT(embedding) AS embedded, COUNT(DISTINCT source) AS sources
         FROM chunks WHERE substr(collection, 1, ${REBUILD_PREFIX.length}) != '${REBUILD_PREFIX}'
         GROUP BY collection ORDER BY collection`
      )
      .all();
  }

  /** {chunk_index -> {content_sha256, embed_model, embedding}} for one source, to reuse vectors in a rebuild. */
  existingEmbeddings(collection, source) {
    const rows = this.db
      .prepare(
        "SELECT chunk_index, content_sha256, embed_model, embedding FROM chunks WHERE collection = ? AND source = ? AND embedding IS NOT NULL"
      )
      .all(collection, source);
    return new Map(rows.map((r) => [r.chunk_index, r]));
  }

  /** Distinct sources in a collection. */
  sources(collection) {
    return this.db.prepare("SELECT DISTINCT source FROM chunks WHERE collection = ?").all(collection).map((r) => r.source);
  }

  /** Drops every chunk of a collection (used for a leftover or refused rebuild copy). */
  dropCollection(collection) {
    const info = this.db.prepare("DELETE FROM chunks WHERE collection = ?").run(collection);
    if (info.changes) this.generation++;
    return info.changes;
  }

  /**
   * mn-05 (mnemosyne#101): puts a finished rebuild copy in place of the live
   * collection in one transaction. Until it commits, the old rows answer; a
   * crash before it leaves them untouched.
   */
  swapCollection(shadow, live) {
    const tx = this.db.transaction(() => {
      this.db.prepare("DELETE FROM chunks WHERE collection = ?").run(live);
      return this.db.prepare("UPDATE chunks SET collection = ? WHERE collection = ?").run(live, shadow).changes;
    });
    const moved = tx();
    this.generation++;
    return moved;
  }

  listCollections() {
    return this.stats().map((s) => s.collection);
  }
}

const _stores = new Map();

/** One open store per directory per process. */
export function openStore(dir) {
  let store = _stores.get(dir);
  if (!store) {
    store = new EmbeddedStore(dir);
    _stores.set(dir, store);
  }
  return store;
}

/** Closes every open store (tests / shutdown). */
export function closeStores() {
  for (const store of _stores.values()) store.close();
  _stores.clear();
}
