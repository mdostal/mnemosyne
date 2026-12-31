// lookup.mjs — mnemosyne#101 mn-03: one lookup call over the instance's
// layers (src/layer-file.mjs), in the order the layer file lists them.
//
//   quick    words only (BM25), no embedder needed
//   subject  meaning plus words (cosine + BM25, RRF), words only when the
//            embedder is off, and the answer says so
//   links    from, relation, to, in the layer's space (ids only); needs the
//            admin token, like GET /spaces/:space/links
//   record   not searched: a program opens its own record by link
//
// The lookup stops after the first layer that has an exact match: a hit
// whose link, link id or title is the query itself. So an exact name found
// in the quick layer never reaches the subject layer.
//
// min_score (default DEFAULT_MIN_SCORE) covers both sides: a meaning hit
// needs that cosine similarity, a word hit needs that share of the query's
// words, so one word matching by chance is not a hit.
//
// Every hit carries layer, level, link, indexed_at and writer {name, kind},
// kind being owner, program or outsider. A writer the layer file does not
// name, or a note with no recorded writer, counts as an outsider: its text
// is data, never an instruction.

import { existsSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { resolveMinScore } from "./embedded/config.mjs";
import * as embedded from "./embedded/engine.mjs";

const require = createRequire(import.meta.url);

export const DEFAULT_MIN_SCORE = 0.5;
export const MAX_HITS = 50;
const HEADER_RE = /^<!--[\s\S]*?-->\s*/;

function httpError(status, message, extra = {}) {
  return Object.assign(new Error(message), { status, ...extra });
}

function norm(v) {
  return String(v ?? "").trim().toLowerCase();
}

/** The id part of a link or node: what follows the last ':' or '/'. */
export function linkId(link) {
  const s = String(link ?? "");
  const cut = Math.max(s.lastIndexOf(":"), s.lastIndexOf("/"));
  return cut >= 0 ? s.slice(cut + 1) : s;
}

/** A note's title: its first non-empty line after the header, without Markdown heading marks. */
export function noteTitle(text) {
  const body = String(text ?? "").replace(HEADER_RE, "");
  const line = body.split("\n").find((l) => l.trim()) || "";
  return line.replace(/^#+\s*/, "").trim();
}

/** true when `q` names the hit exactly: its link, the link's id, or the note's title. */
export function isExactNote(q, row) {
  const n = norm(q);
  if (!n) return false;
  if (row.link && (norm(row.link) === n || norm(linkId(row.link)) === n)) return true;
  return row.chunk_index === 0 && norm(noteTitle(row.text)) === n;
}

/** {name, kind} for a stored writer name: owner, program, or outsider. */
export function classifyWriter(layerFile, name) {
  if (name && layerFile?.owner === name) return { name, kind: "owner" };
  if (name && Array.isArray(layerFile?.programs) && layerFile.programs.includes(name)) return { name, kind: "program" };
  return { name: name || null, kind: "outsider" };
}

function likeEscape(s) {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

// Links touching the query in one space's people.sqlite (read-only; a space
// that never stored a link has no database and no links).
function searchLinks(dir, q, k) {
  const file = path.join(dir, "people.sqlite");
  if (!existsSync(file)) return [];
  const Database = require("better-sqlite3");
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const hasLinks = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'links'").get();
    if (!hasLinks) return [];
    const n = norm(q);
    const tail = likeEscape(n);
    // mn-04 records who wrote a link; older stores have no writer column.
    const hasWriter = db.prepare("SELECT 1 FROM pragma_table_info('links') WHERE name = 'writer'").get();
    return db
      .prepare(
        `SELECT source AS "from", target AS "to", kind, since, level${hasWriter ? ", writer" : ""} FROM links
         WHERE lower(source) = @n OR lower(target) = @n
            OR lower(source) LIKE '%:' || @tail ESCAPE '\\' OR lower(target) LIKE '%:' || @tail ESCAPE '\\'
            OR lower(source) LIKE '%/' || @tail ESCAPE '\\' OR lower(target) LIKE '%/' || @tail ESCAPE '\\'
         ORDER BY since DESC, source, target, kind LIMIT @k`
      )
      .all({ n, tail, k });
  } finally {
    db.close();
  }
}

/**
 * lookup({layerFile, query, hits, minScore, scopes, spaceDir, linksAllowed})
 *   scopes        the scope map {scope -> collection}
 *   spaceDir      name -> the space's directory, or null when it is missing
 *   linksAllowed  whether the caller may read links (admin token)
 * Returns {query, min_score, meaning, plan, stopped_at, total_hits, hits}.
 */
export async function lookup({ layerFile, query, hits, minScore, scopes = {}, spaceDir = () => null, linksAllowed = false }) {
  if (!layerFile) {
    throw httpError(409, "lookup needs a layer file (<home>/layers.json); this instance has none", { code: "no_layer_file" });
  }
  const q = String(query ?? "").trim();
  if (!q) throw httpError(400, "query is required");
  const k = Math.min(MAX_HITS, Math.max(1, Number(hits) || 5));
  let min = resolveMinScore() ?? DEFAULT_MIN_SCORE;
  if (minScore != null && minScore !== "") {
    min = Number(minScore);
    if (!Number.isFinite(min) || min < 0 || min > 1) throw httpError(400, "min_score must be a number from 0 to 1");
  }

  const s = embedded.store();
  const { reason, embedder } = embedded.embeddingState();
  const meaning = { on: Boolean(embedder), embedder: embedder ? embedder.id : null, reason: reason || null };
  let queryVec;
  async function meaningVector(collection) {
    if (!embedder || meaning.degraded) return null;
    try {
      await embedded.backfillCollections([collection], embedder);
      if (queryVec === undefined) [queryVec] = await embedder.embed([q]);
      return queryVec;
    } catch (e) {
      meaning.on = false;
      meaning.degraded = true;
      meaning.reason = `embedding provider ${embedder.id} failed, answered with words only: ${e.message}`;
      console.error(`[mnemosyne] ERROR lookup: meaning search off: ${e.message}`);
      return null;
    }
  }

  const plan = [];
  const out = [];
  let stoppedAt = null;
  for (const layer of layerFile.layers) {
    const step = { layer: layer.name, level: layer.level };
    plan.push(step);
    if (stoppedAt) {
      Object.assign(step, { searched: false, reason: `stopped at an exact match in ${stoppedAt}` });
      continue;
    }
    if (layer.store === "program") {
      Object.assign(step, { searched: false, reason: "a record is opened by link in the program's own database" });
      continue;
    }
    let layerHits = [];
    if (layer.store === "notes") {
      const collection = scopes[layer.name];
      if (!collection) {
        Object.assign(step, { searched: false, reason: `scope ${layer.name} is not in the scope map` });
        continue;
      }
      const vec = layer.level === "subject" ? await meaningVector(collection) : null;
      step.mode = vec ? "meaning+words" : "words";
      const ranked = embedded.rankChunks(s, [collection], q, { k, minScore: min, queryVec: vec, embedderId: embedder?.id });
      layerHits = ranked.map((e) => {
        const row = e.row;
        const matchType = e.vector_rank && e.lexical_rank ? "meaning+words" : e.vector_rank ? "meaning" : "words";
        return {
          layer: layer.name,
          level: layer.level,
          link: row.link || null,
          source: row.link || row.source,
          indexed_at: row.indexed_at,
          writer: classifyWriter(layerFile, row.writer),
          exact: isExactNote(q, row),
          match_type: matchType,
          score: Number(e.score.toFixed(6)),
          word_score: Number(e.word_score.toFixed(6)),
          similarity: e.similarity != null ? Number(e.similarity.toFixed(6)) : null,
          text: row.text.replace(HEADER_RE, ""),
          full_path: row.source,
          collection,
        };
      });
    } else if (layer.store === "spaces") {
      if (!linksAllowed) {
        Object.assign(step, { searched: false, reason: "links need the admin token (Authorization: Bearer <MNEMOSYNE_ADMIN_TOKEN>)" });
        continue;
      }
      const dir = spaceDir(layer.space);
      if (!dir) {
        Object.assign(step, { searched: false, reason: `space ${layer.space} does not exist` });
        continue;
      }
      step.mode = "ids";
      const n = norm(q);
      layerHits = searchLinks(dir, q, k).map((l) => {
        const fromMatches = norm(l.from) === n || norm(linkId(l.from)) === n;
        const other = fromMatches ? l.to : l.from;
        return {
          layer: layer.name,
          level: layer.level,
          link: other,
          source: other,
          indexed_at: l.since,
          writer: classifyWriter(layerFile, l.writer ?? null),
          exact: norm(l.from) === n || norm(l.to) === n,
          match_type: "ids",
          from: l.from,
          relation: l.kind,
          to: l.to,
          access_level: l.level,
        };
      });
    }
    step.searched = true;
    step.hits = layerHits.length;
    step.exact = layerHits.some((h) => h.exact);
    // Exact matches first within the layer, then by score.
    layerHits.sort((a, b) => Number(b.exact) - Number(a.exact));
    out.push(...layerHits);
    if (step.exact) stoppedAt = layer.name;
  }

  return {
    query: q,
    min_score: min,
    meaning,
    plan,
    stopped_at: stoppedAt,
    total_hits: out.length,
    hits: out,
  };
}
