// layer-file.mjs: one layer file per instance (mnemosyne#101 mn-02).
//
// <home>/layers.json names each layer of a program's own instance, the store
// it lives in, who may write it, and the link kinds it holds. The server reads
// it at start, stops with a clear message when it is wrong, and creates every
// layer before it listens. With no file nothing changes.
//
//   {
//     "owner": "mathew",                   // optional: the person the instance belongs to
//     "programs": ["gigradar", "suada"],   // optional: our own programs
//     "layers": [                          // in lookup order (quick, subject, links, ...)
//       { "name": "quick",   "level": "quick",   "writers": ["gigradar"], "link_kinds": ["job"] },
//       { "name": "subject", "level": "subject", "writers": ["gigradar"], "link_kinds": ["job", "skill"] },
//       { "name": "links",   "level": "links",   "writers": ["gigradar"], "link_kinds": ["skill", "project"] },
//       { "name": "record",  "level": "record",  "store": "program" }
//     ]
//   }
//
// Levels (design-discussion.md section 2): quick = words, exact and near-exact;
// subject = meaning plus words, a short summary and a link; links = from,
// relation, to (the spaces links store, ids only); record = the program's own
// database, opened by link (nothing of it is stored here).
//
// Every name (layer, writer, owner, program, link kind) uses letters, digits,
// '-' and '_' only. A link is `program:kind/id`, so a name with a colon or a
// slash would make links ambiguous.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export const LAYER_FILE = "layers.json";
export const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const NAME_RULE = "letters, digits, '-' and '_' (1-64 characters)";

/** level -> the stores it may live in; the first is the default. */
export const LEVEL_STORES = Object.freeze({
  quick: ["notes"],
  subject: ["notes"],
  links: ["spaces"],
  record: ["program"],
});
export const LEVELS = Object.freeze(Object.keys(LEVEL_STORES));

const TOP_KEYS = new Set(["owner", "programs", "layers"]);
const LAYER_KEYS = new Set(["name", "level", "store", "collection", "space", "writers", "link_kinds", "description"]);
const COLLECTION_RE = /^[A-Za-z][A-Za-z0-9_-]{0,127}$/;

function layerError(file, message) {
  const err = new Error(`layer file ${file}: ${message}`);
  err.code = "BAD_LAYER_FILE";
  err.status = 2;
  return err;
}

export function layerFilePath(home) {
  return home ? path.join(home, LAYER_FILE) : null;
}

function checkName(file, value, what) {
  if (typeof value !== "string" || !NAME_RE.test(value)) {
    throw layerError(file, `${what} ${JSON.stringify(value)} is not allowed: use only ${NAME_RULE}`);
  }
  return value;
}

function checkNames(file, value, what, { required = false } = {}) {
  if (value === undefined) {
    if (required) throw layerError(file, `${what} is required (a list of names)`);
    return [];
  }
  if (!Array.isArray(value)) throw layerError(file, `${what} must be a list of names`);
  if (required && value.length === 0) throw layerError(file, `${what} must name at least one writer`);
  const seen = new Set();
  for (const v of value) {
    checkName(file, v, `${what} entry`);
    if (seen.has(v)) throw layerError(file, `${what} names ${JSON.stringify(v)} twice`);
    seen.add(v);
  }
  return [...value];
}

/**
 * Validates a parsed layer file. Returns the normalized form; throws an error
 * naming the bad field, the bad value and what is allowed.
 */
export function validateLayerFile(raw, file = LAYER_FILE) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw layerError(file, "must be a JSON object with a `layers` list");
  for (const k of Object.keys(raw)) {
    if (!TOP_KEYS.has(k)) throw layerError(file, `unknown field ${JSON.stringify(k)} (allowed: ${[...TOP_KEYS].join(", ")})`);
  }
  const owner = raw.owner === undefined ? null : checkName(file, raw.owner, "owner");
  const programs = checkNames(file, raw.programs, "programs");
  if (!Array.isArray(raw.layers) || raw.layers.length === 0) throw layerError(file, "`layers` must be a non-empty list");
  const names = new Set();
  const layers = raw.layers.map((l, i) => {
    if (!l || typeof l !== "object" || Array.isArray(l)) throw layerError(file, `layers[${i}] must be an object`);
    for (const k of Object.keys(l)) {
      if (!LAYER_KEYS.has(k)) {
        throw layerError(file, `layers[${i}]: unknown field ${JSON.stringify(k)} (allowed: ${[...LAYER_KEYS].join(", ")})`);
      }
    }
    const name = checkName(file, l.name, `layers[${i}] name`);
    if (names.has(name)) throw layerError(file, `layer name ${JSON.stringify(name)} is used twice`);
    names.add(name);
    if (!LEVELS.includes(l.level)) {
      throw layerError(file, `layer ${name}: level ${JSON.stringify(l.level)} is not one of ${LEVELS.join(", ")}`);
    }
    const stores = LEVEL_STORES[l.level];
    const store = l.store === undefined ? stores[0] : l.store;
    if (!stores.includes(store)) {
      throw layerError(file, `layer ${name}: store ${JSON.stringify(store)} does not hold a ${l.level} layer (allowed: ${stores.join(", ")})`);
    }
    if (l.collection !== undefined && (store !== "notes" || typeof l.collection !== "string" || !COLLECTION_RE.test(l.collection))) {
      throw layerError(file, `layer ${name}: collection is only for notes layers and must start with a letter, then letters, digits, '-' or '_'`);
    }
    if (l.space !== undefined && (store !== "spaces" || typeof l.space !== "string" || !l.space.trim())) {
      throw layerError(file, `layer ${name}: space is only for links layers and must be a non-empty name`);
    }
    if (l.description !== undefined && typeof l.description !== "string") {
      throw layerError(file, `layer ${name}: description must be a string`);
    }
    const writers = checkNames(file, l.writers, `layer ${name} writers`, { required: store !== "program" });
    const link_kinds = checkNames(file, l.link_kinds, `layer ${name} link_kinds`);
    return {
      name,
      level: l.level,
      store,
      ...(l.collection !== undefined ? { collection: l.collection } : {}),
      ...(store === "spaces" ? { space: l.space ? l.space.trim() : name } : {}),
      writers,
      link_kinds,
      ...(l.description ? { description: l.description } : {}),
    };
  });
  return { path: file, owner, programs, layers };
}

/** The instance's layer file, or null when the home has none (or there is no home). */
export function loadLayerFile(home) {
  const file = layerFilePath(home);
  if (!file || !existsSync(file)) return null;
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw layerError(file, `is not valid JSON: ${e.message}`);
  }
  return validateLayerFile(raw, file);
}

/** The collection a notes layer writes to: its own name, or `collection`, under the instance prefix. */
export function layerCollection(layer, prefix = process.env.MNEMOSYNE_COLLECTION_PREFIX || "") {
  if (layer.collection) return layer.collection.startsWith(prefix) ? layer.collection : `${prefix}${layer.collection}`;
  const base = `${prefix}${layer.name}`;
  // Collection names start with a letter; a layer named `2024` with no prefix gets one.
  return /^[A-Za-z]/.test(base) ? base : `layer_${base}`;
}

/**
 * Creates every layer: a scope in config.toml for each notes layer and a
 * space for each links layer. Existing scopes and spaces are kept.
 * `ensureScope(name, collection)` -> {added, collection};
 * `spaces` is a createSpaces() instance. Returns the per-layer state.
 */
export async function ensureLayers(layerFile, { ensureScope, spaces }) {
  const state = {};
  for (const layer of layerFile.layers) {
    if (layer.store === "notes") {
      const r = await ensureScope(layer.name, layerCollection(layer));
      state[layer.name] = { collection: r.collection, created: r.added };
    } else if (layer.store === "spaces") {
      const existing = spaces.list().find((s) => s.name === layer.space);
      const space = existing || spaces.create({ name: layer.space });
      state[layer.name] = { space_id: space.id, created: !existing };
    } else {
      state[layer.name] = { created: false };
    }
  }
  return state;
}

/** The layer a scope belongs to, or null. */
export function layerForScope(layerFile, scope) {
  if (!layerFile || scope == null) return null;
  return layerFile.layers.find((l) => l.store === "notes" && l.name === String(scope)) || null;
}

/** The writer a request names: body `writer`, else the X-Mnemosyne-Writer header. */
export function requestWriter(req, body) {
  const fromBody = body && typeof body.writer === "string" ? body.writer.trim() : "";
  if (fromBody) return fromBody;
  const h = req.headers["x-mnemosyne-writer"];
  return typeof h === "string" ? h.trim() : "";
}

/**
 * null when `writer` may write every scope in `scopes`, else [403, body].
 * Scopes that are not layers are left to the usual rules.
 */
export function checkLayerWriter(layerFile, scopes, writer) {
  if (!layerFile) return null;
  for (const scope of new Set(scopes)) {
    const layer = layerForScope(layerFile, scope);
    if (!layer) continue;
    if (!writer) {
      return [403, {
        error: `layer '${layer.name}' takes writes only from ${layer.writers.join(", ")}; name the writer (body "writer" or header X-Mnemosyne-Writer)`,
        code: "writer_required",
        layer: layer.name,
      }];
    }
    if (!layer.writers.includes(writer)) {
      return [403, {
        error: `writer '${writer}' may not write layer '${layer.name}' (the layer file names: ${layer.writers.join(", ")})`,
        code: "writer_not_allowed",
        layer: layer.name,
      }];
    }
  }
  return null;
}

/** What /health shows for the layers. */
export function describeLayers(layerFile, state = {}) {
  return layerFile.layers.map((l) => ({
    name: l.name,
    level: l.level,
    store: l.store,
    ...(state[l.name] || {}),
    ...(l.store === "spaces" ? { space: l.space } : {}),
    writers: l.writers,
    link_kinds: l.link_kinds,
  }));
}
