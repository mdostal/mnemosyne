#!/usr/bin/env node
// mnemosyne-move-client-points.mjs — PANT-2069 one-off: move client memory
// (Firefly Events / flayr) out of Pantheon's shared `top` scope into the
// client's scope.
//
//   node bin/mnemosyne-move-client-points.mjs                 # dry run (default): list only
//   node bin/mnemosyne-move-client-points.mjs --apply         # copy, verify, then delete from top
//   options: --from top --client firefly-events --report out.json
//            --source-collection X --target-collection Y      # skip `swarm-memory config`
//
// What it does, per note file (all chunks of a file move together, so a long
// note whose later chunks carry no FFE ref still moves whole):
//   1) scroll every point of the source collection (only the source scope's
//      points when the collection is shared via the fallback filter key);
//   2) a file is a candidate when any of its chunks carries a client marker
//      (src/client-guard.mjs, the same rule the server now enforces), judged
//      on chunk text, the file path and the note's tag (from its filename);
//   3) --apply: upsert each candidate point into the target collection under
//      the SAME point id, vector and payload (text, provenance, timestamps
//      kept), plus a `migrated_from` record; read every one back and check id,
//      text and vector length; only then delete exactly those point ids from
//      the source. Nothing is deleted for a file whose copy didn't verify.
//
// Idempotent: point ids are kept, so a re-run upserts the same points again
// (no duplicates) and a finished run finds nothing left to move.
//
// Never deletes a collection; the only delete is by explicit point id, after
// a verified copy (operator authorisation on PANT-839 / PANT-2069).
//
// Qdrant: SWARM_MEMORY_QDRANT_URL / SWARM_MEMORY_QDRANT_API_KEY, else
// ~/.config/swarm-memory/config.toml [qdrant] url and ~/.config/swarm-memory/qdrant.key
// (the same resolution mnemosyne/inventory/qdrant_inventory.py uses).

import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { CLIENTS, detectClientMarker } from "../src/client-guard.mjs";

const PAGE = 256;

export function parseArgs(argv) {
  const opts = { apply: false, from: "top", client: "firefly-events", report: null, sourceCollection: null, targetCollection: null, filterKey: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === "--apply") opts.apply = true;
    else if (a === "--dry-run") opts.apply = false;
    else if (a === "--from") opts.from = next();
    else if (a === "--client") opts.client = next();
    else if (a === "--report") opts.report = next();
    else if (a === "--source-collection") opts.sourceCollection = next();
    else if (a === "--target-collection") opts.targetCollection = next();
    else if (a === "--filter-key") opts.filterKey = next();
    else throw new Error(`unknown argument ${a}`);
  }
  if (!CLIENTS[opts.client]) throw new Error(`unknown client '${opts.client}'. known: ${Object.keys(CLIENTS).join(", ")}`);
  return opts;
}

// The [qdrant] table's url. The header must start a line: example-host's config
// mentions "[qdrant]" in a comment above the real table.
export function qdrantUrlFromToml(toml) {
  const section = /^\[qdrant\][^\n]*\n([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(toml)?.[1] || "";
  return /^\s*url\s*=\s*["']?([^"'\n]+)["']?/m.exec(section)?.[1]?.trim() || "";
}

export async function qdrantConfig() {
  let url = process.env.SWARM_MEMORY_QDRANT_URL || "";
  let key = process.env.SWARM_MEMORY_QDRANT_API_KEY || "";
  const dir = path.join(homedir(), ".config", "swarm-memory");
  if (!url) {
    url = qdrantUrlFromToml(await readFile(path.join(dir, "config.toml"), "utf8").catch(() => ""));
  }
  if (!key) key = (await readFile(path.join(dir, "qdrant.key"), "utf8").catch(() => "")).trim();
  if (!url) throw new Error("Qdrant URL not configured: set SWARM_MEMORY_QDRANT_URL or ~/.config/swarm-memory/config.toml [qdrant] url");
  return { url: url.replace(/\/+$/, ""), key };
}

export function qdrantClient({ url, key }, fetchFn = fetch) {
  async function call(method, route, body) {
    const res = await fetchFn(url + route, {
      method,
      headers: { "content-type": "application/json", ...(key ? { "api-key": key } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Qdrant ${method} ${route} -> HTTP ${res.status}: ${JSON.stringify(json).slice(0, 300)}`);
    return json.result;
  }
  return {
    info: (c) => call("GET", `/collections/${encodeURIComponent(c)}`),
    scroll: (c, body) => call("POST", `/collections/${encodeURIComponent(c)}/points/scroll`, body),
    retrieve: (c, ids) => call("POST", `/collections/${encodeURIComponent(c)}/points`, { ids, with_payload: true, with_vector: true }),
    upsert: (c, points) => call("PUT", `/collections/${encodeURIComponent(c)}/points?wait=true`, { points }),
    delete: (c, ids) => call("POST", `/collections/${encodeURIComponent(c)}/points/delete?wait=true`, { points: ids }),
  };
}

export function pointText(p) {
  const pl = p.payload || {};
  return String(pl.text ?? pl.content ?? pl.chunk ?? pl.page_content ?? pl.document ?? "");
}

export function pointPath(p) {
  const pl = p.payload || {};
  return String(pl.full_path ?? pl.source ?? pl.path ?? pl.file ?? "");
}

// remember() names note files `<ISO stamp>-<tag>-<8 hex>.md`.
export function noteTag(file) {
  const base = path.basename(String(file || ""));
  const m = /^\d{4}-\d{2}-\d{2}T[\d-]+Z-(.+)-[0-9a-f]{8}\.md$/i.exec(base);
  return m ? m[1] : null;
}

function vectorLength(v) {
  if (Array.isArray(v)) return v.length;
  if (v && typeof v === "object") return Object.values(v).reduce((n, x) => n + (Array.isArray(x) ? x.length : 0), 0);
  return 0;
}

/** Groups points by file and marks a file when any chunk carries a client marker. */
export function findCandidates(points, client) {
  const byFile = new Map();
  for (const p of points) {
    const file = pointPath(p) || `point:${p.id}`;
    if (!byFile.has(file)) byFile.set(file, []);
    byFile.get(file).push(p);
  }
  const files = [];
  for (const [file, pts] of byFile) {
    let found = null;
    for (const p of pts) {
      found = detectClientMarker({ text: pointText(p), cwd: pointPath(p), tag: noteTag(file), repo: p.payload?.repo });
      if (found) break;
    }
    if (found && found.client === client) files.push({ file, marker: found.marker, points: pts });
  }
  return files;
}

async function scrollAll(q, collection, filter) {
  const out = [];
  let offset = null;
  do {
    const page = await q.scroll(collection, { limit: PAGE, with_payload: true, with_vector: true, ...(filter ? { filter } : {}), ...(offset != null ? { offset } : {}) });
    out.push(...(page.points || []));
    offset = page.next_page_offset ?? null;
  } while (offset != null);
  return out;
}

export async function run(opts, { q, scopes, fallbackCollection, filterKey = "project_scope", log = console.log, now = () => new Date().toISOString() }) {
  const target = CLIENTS[opts.client].scope;
  const sourceCollection = opts.sourceCollection || scopes[opts.from];
  const targetCollection = opts.targetCollection || scopes[target];
  if (!sourceCollection) throw new Error(`scope '${opts.from}' has no collection`);
  if (!targetCollection) throw new Error(`scope '${target}' is not registered; register it (POST /lanes + POST /collections) first`);
  if (sourceCollection === targetCollection) throw new Error(`'${opts.from}' and '${target}' share collection ${sourceCollection}; moving by collection would be a no-op`);
  const key = opts.filterKey || filterKey;
  const sharedSource = sourceCollection === fallbackCollection;
  const sharedTarget = targetCollection === fallbackCollection;

  const [srcInfo, dstInfo] = await Promise.all([q.info(sourceCollection), q.info(targetCollection)]);
  const dim = (i) => JSON.stringify(i?.config?.params?.vectors ?? null);
  if (dim(srcInfo) !== dim(dstInfo)) {
    throw new Error(`vector config differs: ${sourceCollection}=${dim(srcInfo)} ${targetCollection}=${dim(dstInfo)}; a copied vector would not be recallable`);
  }

  const filter = sharedSource ? { must: [{ key, match: { value: opts.from } }] } : null;
  const points = await scrollAll(q, sourceCollection, filter);
  const files = findCandidates(points, opts.client);
  const total = files.reduce((n, f) => n + f.points.length, 0);
  const report = {
    mode: opts.apply ? "apply" : "dry-run",
    at: now(),
    from: { scope: opts.from, collection: sourceCollection, points_scanned: points.length },
    to: { scope: target, collection: targetCollection },
    candidates: { files: files.length, points: total },
    files: files.map((f) => ({
      file: f.file,
      marker: f.marker,
      point_ids: f.points.map((p) => p.id),
      snippet: pointText(f.points[0]).replace(/\s+/g, " ").slice(0, 160),
    })),
    moved: { files: 0, points: 0 },
    failed: [],
  };
  log(`[move] ${report.mode}: ${points.length} points scanned in ${opts.from} (${sourceCollection}); ${files.length} files / ${total} points are ${opts.client}`);
  if (!opts.apply) return report;

  for (const f of files) {
    const ids = f.points.map((p) => p.id);
    try {
      const copies = f.points.map((p) => {
        const payload = { ...(p.payload || {}) };
        // A scope tag naming the source would make the copy look like `top`
        // memory; in the shared fallback collection the tag is what recall filters on.
        if (payload[key] === opts.from || sharedTarget) payload[key] = target;
        payload.migrated_from = { scope: opts.from, collection: sourceCollection, point_id: p.id, at: report.at, by: "PANT-2069" };
        return { id: p.id, vector: p.vector, payload };
      });
      await q.upsert(targetCollection, copies);
      const back = await q.retrieve(targetCollection, ids);
      const got = new Map((back || []).map((p) => [String(p.id), p]));
      for (const p of f.points) {
        const b = got.get(String(p.id));
        if (!b) throw new Error(`point ${p.id} not readable in ${targetCollection} after upsert`);
        if (pointText(b) !== pointText(p)) throw new Error(`point ${p.id} text differs after copy`);
        if (vectorLength(b.vector) !== vectorLength(p.vector) || vectorLength(b.vector) === 0) throw new Error(`point ${p.id} vector missing or wrong length after copy`);
      }
      await q.delete(sourceCollection, ids);
      report.moved.files++;
      report.moved.points += ids.length;
      log(`[move] moved ${ids.length} point(s): ${f.file} (${f.marker})`);
    } catch (e) {
      report.failed.push({ file: f.file, point_ids: ids, error: String(e.message || e) });
      log(`[move] FAILED ${f.file}: ${e.message || e} (left in ${opts.from})`);
    }
  }
  log(`[move] done: moved ${report.moved.files} files / ${report.moved.points} points; ${report.failed.length} failed`);
  return report;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const q = qdrantClient(await qdrantConfig());
  let scopes = {};
  let fallbackCollection = null;
  if (!opts.sourceCollection || !opts.targetCollection) {
    const { scopeMap } = await import("../src/engine.mjs");
    const m = await scopeMap();
    scopes = m.scopes;
    fallbackCollection = m.fallback_collection;
  }
  const report = await run(opts, { q, scopes, fallbackCollection });
  const json = JSON.stringify(report, null, 2);
  if (opts.report) await writeFile(opts.report, json + "\n");
  else process.stdout.write(json + "\n");
  if (report.failed.length) process.exit(1);
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("mnemosyne-move-client-points.mjs")) {
  main().catch((e) => {
    console.error(`[move] error: ${e.message || e}`);
    process.exit(2);
  });
}
