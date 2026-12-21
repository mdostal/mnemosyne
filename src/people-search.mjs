import { fromBlob, toBlob, normalize, ftsQuery } from "./embedded/store.mjs";

// One row per source. Only content is tokenized. Secure deletion also removes
// old terms from FTS segments instead of waiting for a future segment merge.
export function initSearch(db, endpoint) {
  db.transaction(() => {
    db.exec("CREATE TABLE IF NOT EXISTS search_backend (target TEXT NOT NULL)");
    const backend = db.prepare("SELECT target FROM search_backend").get();
    if (backend) {
      if (backend.target && backend.target !== endpoint) throw new Error("people vector store changed");
      if (!backend.target && endpoint) {
        // Existing local rows can move to Qdrant. Never abandon an external
        // store on a config change, since forget must still reach its points.
        db.prepare("UPDATE search_backend SET target = ?").run(endpoint);
        db.exec("UPDATE person_fts SET model = NULL, vector = NULL");
      }
      return;
    }
    db.prepare("INSERT INTO search_backend VALUES (?)").run(endpoint ?? "");
    db.exec(`
      CREATE VIRTUAL TABLE person_fts USING fts5(content, person UNINDEXED, level UNINDEXED,
        record_key UNINDEXED, chat UNINDEXED, point UNINDEXED, model UNINDEXED, vector UNINDEXED);
      INSERT INTO person_fts(person_fts,rank) VALUES('secure-delete',1);
      INSERT INTO person_fts(content,person,level,record_key,point)
        SELECT key || ' ' || value, person, level, key, lower(hex(randomblob(16))) FROM records;
      INSERT INTO person_fts(content,person,level,chat,point)
        SELECT text, person, level, id, lower(hex(randomblob(16))) FROM conversations;
    `);
  }).immediate();
}

export async function indexPerson(db, person, { embedder, remote }) {
  if (!embedder) return;
  const rows = db.prepare(`SELECT rowid, content, level, point FROM person_fts
    WHERE person = ? AND model IS NOT ?`).all(person, embedder.id);
  if (!rows.length) return;
  const vectors = await embedder.embed(rows.map(row => row.content));
  if (remote) await remote.put(rows.map(({ point, level }, i) => ({
    id: point, vector: vectors[i], payload: { person, level },
  })));
  const update = db.prepare("UPDATE person_fts SET model = ?, vector = ? WHERE rowid = ?");
  rows.forEach(({ rowid }, i) =>
    update.run(embedder.id, remote ? null : toBlob(normalize(vectors[i])), rowid));
}

export function removeSearch(db, person, removedPoints) {
  const vectors = removedPoints ?? db.prepare(
    "SELECT count(*) AS n FROM person_fts WHERE person = ? AND vector IS NOT NULL").get(person).n;
  const words = db.prepare("DELETE FROM person_fts WHERE person = ?").run(person).changes;
  return { words, vectors };
}

export async function searchPerson(db, person, levels, body, backend) {
  const { query, mode = "both", hits = 10 } = body ?? {};
  if (typeof query !== "string" || !query.trim() || query.length > 4096 || query.includes("\0") ||
      !["words", "meaning", "both"].includes(mode) || !Number.isInteger(hits) || hits < 1 || hits > 100) {
    return [400, { error: "invalid people search" }];
  }
  const { embedder, remote } = backend;
  if (mode === "meaning" && !embedder) return [503, { error: "local embedding provider required" }];
  const scope = "person = ? AND (? IS NULL OR level IN (SELECT value FROM json_each(?)))";
  const args = [person, levels, levels];
  // Reciprocal rank fusion keeps BM25 and cosine on comparable scales.
  const scores = new Map();
  function rank(points) {
    points.slice(0, hits).forEach((point, i) => scores.set(point, (scores.get(point) ?? 0) + 1 / (61 + i)));
  }
  const match = ftsQuery(query);
  if (mode !== "meaning" && match) {
    rank(db.prepare(`SELECT point FROM person_fts WHERE person_fts MATCH ? AND ${scope}
      ORDER BY rank LIMIT ?`).pluck().all(match, ...args, hits));
  }
  if (mode !== "words" && embedder) {
    await indexPerson(db, person, backend);
    const rows = db.prepare(`SELECT point, vector FROM person_fts WHERE ${scope}`).all(...args);
    if (rows.length) {
      const [vector] = await embedder.embed([query]);
      if (remote) {
        rank(await remote.find(person, levels && JSON.parse(levels), vector, hits));
      } else {
        const unit = normalize(vector);
        rank(rows.map(row => ({
          point: row.point,
          score: fromBlob(row.vector).reduce((sum, x, i) => sum + x * unit[i], 0),
        })).sort((a, b) => b.score - a.score).map(row => row.point));
      }
    }
  }
  // Never trust a returned point as authorization. Resolve against current
  // local data with the same person and level checks, even for remote results.
  const ranked = [...scores.keys()].sort((a, b) => scores.get(b) - scores.get(a));
  const result = db.prepare(`SELECT point, record_key, chat, level, content FROM person_fts
    WHERE ${scope} AND point IN (SELECT value FROM json_each(?))`).all(...args, JSON.stringify(ranked));
  const byPoint = new Map(result.map(row => [row.point, row]));
  return [200, { hits: ranked.filter(id => byPoint.has(id)).slice(0, hits).map(id => {
    const { record_key: key, chat, level, content } = byPoint.get(id);
    return key === null ? { type: "conversation", id: chat, level, text: content }
      : { type: "record", key, level, value: JSON.parse(content.slice(key.length + 1)) };
  }) }];
}
