// spaces.mjs: walled-off spaces with their own keys (PANT-3186, epic PANT-2576).
//
// One MNEMOSYNE_API_TOKEN reads every scope. A Cardea install must reach its
// own people and nothing else (Cardea D58: the wall is the install; inside it,
// levels, and each key gets only its levels). So:
//
// - A space has an opaque id, a name and keys. It owns <spacesRoot>/<id>/,
//   created 0700; later stories put the space's one SQLite file there.
// - A key is shown once, at creation, and only its sha256 is stored
//   (<spacesRoot>/registry.json, 0600). Each key grants read_levels and
//   write_levels.
// - A space key is accepted only under /spaces/<its id>/... (not on the
//   admin routes there). On every other route the server answers 403, the
//   same as no token (see isSpaceKeyBearer and src/server.mjs). A key of
//   space A on /spaces/B/... gets 404, and the body never names B.
// - The admin routes (POST/GET /spaces, POST/DELETE /spaces/:space/keys...)
//   go through the server's API gate and write gate, so with
//   MNEMOSYNE_HOST=0.0.0.0 and no admin token they are refused for everyone.
//
// Nothing here touches engine.mjs, swarm-memory or Qdrant.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { peopleRequest, LEVEL_RE } from "./people.mjs";
import { requestWriter } from "./layer-file.mjs";

/** Every space key starts with this, so the gate can tell one from any other bearer. */
export const SPACE_KEY_PREFIX = "mnsk_";

const SPACE_ID_RE = /^sp_[a-f0-9]{16}$/;
const KEY_ID_RE = /^key_[a-f0-9]{16}$/;
const MAX_LEVELS = 64;
const MAX_NAME = 200;
const MAX_LABEL = 200;

function nonEmpty(v) {
  return v !== undefined && v !== null && String(v).trim() !== "";
}

/** Where spaces live: <MNEMOSYNE_HOME>/spaces, else ~/.mnemosyne/spaces. */
export function spacesRoot(env = process.env) {
  if (nonEmpty(env.MNEMOSYNE_HOME)) return path.join(path.resolve(String(env.MNEMOSYNE_HOME).trim()), "spaces");
  return path.join(homedir(), ".mnemosyne", "spaces");
}

export function sha256Hex(text) {
  return createHash("sha256").update(String(text)).digest("hex");
}

function httpError(status, message, code) {
  return Object.assign(new Error(message), { status, code });
}

function validLevels(value, field) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_LEVELS) {
    throw httpError(400, `${field} must be an array of at most ${MAX_LEVELS} level ids`, "bad_levels");
  }
  for (const l of value) {
    if (typeof l !== "string" || !LEVEL_RE.test(l)) {
      throw httpError(400, `${field}: each level id is 1-64 of A-Z a-z 0-9 _ . : -`, "bad_levels");
    }
  }
  return [...new Set(value)];
}

/** The bearer token of a request, or "" when there is none. */
export function bearerOf(req) {
  const m = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ""));
  return m ? m[1].trim() : "";
}

/** True when the request carries something shaped like a space key (valid or not). */
export function isSpaceKeyBearer(req) {
  return bearerOf(req).startsWith(SPACE_KEY_PREFIX);
}

/**
 * The space registry. State is one JSON file, written atomically (temp file
 * + rename, 0600) and synchronously, so writes never interleave within the
 * single server process.
 */
export function createSpaces({ root = spacesRoot() } = {}) {
  const registryPath = path.join(root, "registry.json");
  let state = null;

  function ensureRoot() {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    chmodSync(root, 0o700);
  }

  function load() {
    if (state) return state;
    if (existsSync(registryPath)) {
      const parsed = JSON.parse(readFileSync(registryPath, "utf8"));
      state = { spaces: Array.isArray(parsed.spaces) ? parsed.spaces : [] };
    } else {
      state = { spaces: [] };
    }
    return state;
  }

  function save() {
    ensureRoot();
    const tmp = `${registryPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, registryPath);
  }

  function find(spaceId) {
    if (!SPACE_ID_RE.test(String(spaceId))) return null;
    return load().spaces.find((s) => s.id === spaceId) || null;
  }

  function publicSpace(s) {
    return {
      id: s.id,
      name: s.name,
      created_at: s.created_at,
      keys: s.keys.map((k) => ({
        key_id: k.key_id,
        label: k.label,
        read_levels: k.read_levels,
        write_levels: k.write_levels,
        created_at: k.created_at,
      })),
    };
  }

  return {
    root,

    /** The directory a space owns (absolute), or null for an unknown id. */
    dirOf(spaceId) {
      return find(spaceId) ? path.join(root, spaceId) : null;
    },

    create({ name } = {}) {
      if (typeof name !== "string" || !name.trim() || name.length > MAX_NAME) {
        throw httpError(400, `name is required (1-${MAX_NAME} chars)`, "bad_name");
      }
      load();
      const id = `sp_${randomBytes(8).toString("hex")}`;
      ensureRoot();
      const dir = path.join(root, id);
      mkdirSync(dir, { mode: 0o700 });
      chmodSync(dir, 0o700);
      const space = { id, name: name.trim(), created_at: new Date().toISOString(), keys: [] };
      state.spaces.push(space);
      save();
      return { id, name: space.name, created_at: space.created_at };
    },

    list() {
      return load().spaces.map(publicSpace);
    },

    get(spaceId) {
      const s = find(spaceId);
      return s ? publicSpace(s) : null;
    },

    /** Returns {key_id, key, ...}; the key itself is never stored or shown again. */
    addKey(spaceId, { label, read_levels, write_levels } = {}) {
      const s = find(spaceId);
      if (!s) throw httpError(404, "not found", "not_found");
      if (label !== undefined && (typeof label !== "string" || label.length > MAX_LABEL)) {
        throw httpError(400, `label must be a string of at most ${MAX_LABEL} chars`, "bad_label");
      }
      const read = validLevels(read_levels, "read_levels");
      const write = validLevels(write_levels, "write_levels");
      const key_id = `key_${randomBytes(8).toString("hex")}`;
      const key = `${SPACE_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
      const entry = {
        key_id,
        label: label || "",
        read_levels: read,
        write_levels: write,
        sha256: sha256Hex(key),
        created_at: new Date().toISOString(),
      };
      s.keys.push(entry);
      save();
      return { key_id, key, space: s.id, label: entry.label, read_levels: read, write_levels: write };
    },

    /** Removes the key; returns false when the space or key is unknown. */
    revokeKey(spaceId, keyId) {
      const s = find(spaceId);
      if (!s || !KEY_ID_RE.test(String(keyId))) return false;
      const before = s.keys.length;
      s.keys = s.keys.filter((k) => k.key_id !== keyId);
      if (s.keys.length === before) return false;
      save();
      return true;
    },

    /**
     * The grant for a presented key: {space, key_id, read_levels,
     * write_levels}, or null. Compares sha256 digests in constant time
     * against every stored key.
     */
    resolveKey(presented) {
      if (typeof presented !== "string" || !presented.startsWith(SPACE_KEY_PREFIX)) return null;
      const given = Buffer.from(sha256Hex(presented), "hex");
      let found = null;
      for (const s of load().spaces) {
        for (const k of s.keys) {
          const want = Buffer.from(k.sha256, "hex");
          if (want.length === given.length && timingSafeEqual(want, given) && !found) {
            found = { space: s.id, key_id: k.key_id, read_levels: [...k.read_levels], write_levels: [...k.write_levels] };
          }
        }
      }
      return found;
    },
  };
}

/**
 * Parses a /spaces path. Returns null when the path is not under /spaces,
 * else {space, rest, admin}: `space` is the second segment (or null for
 * /spaces itself), `rest` the remaining segments, and `admin` whether the
 * route is an operator route (POST/GET /spaces, /spaces/:space/keys[/...]).
 */
export function parseSpacesPath(pathname) {
  if (pathname !== "/spaces" && !pathname.startsWith("/spaces/")) return null;
  const segs = pathname.split("/").slice(2);
  if (segs.length === 0 || (segs.length === 1 && segs[0] === "")) return { space: null, rest: [], admin: true };
  const [space, ...rest] = segs;
  return { space, rest, admin: rest[0] === "keys" };
}

/**
 * Builds the /spaces handler. `apiGate(req, pathname)` and
 * `writeGate(req, route)` are the server's own gates (src/api-auth.mjs and
 * src/server.mjs); `send(res, status, body)` and `readJson(req)` its helpers.
 * Returns an async (req, res, url) -> handled function.
 */
export function createSpacesHandler({ adminToken, vectors, spaces, apiGate, writeGate, send, readJson, layerFile = null }) {
  const queues = new Map();
  const NOT_FOUND = { error: "not found", code: "not_found" };

  return async function handleSpaces(req, res, url) {
    const parsed = parseSpacesPath(url.pathname);
    const route = `${req.method} ${url.pathname}`;
    const bearer = bearerOf(req);

    // A space key: only its own space, never an admin route.
    if (bearer.startsWith(SPACE_KEY_PREFIX)) {
      const grant = spaces.resolveKey(bearer);
      if (!grant) {
        return send(res, 401, { error: "unknown or revoked space key", code: "space_key_invalid" });
      }
      if (parsed.space !== null && parsed.space !== grant.space) return send(res, 404, NOT_FOUND);
      if (parsed.admin) {
        return send(res, 403, { error: "space keys cannot manage spaces or keys", code: "space_key_not_admin" });
      }
      return dispatchSpaceRoute(req, res, url, parsed, grant);
    }

    // Anyone else is the operator: the API gate, then the write gate (admin
    // token, or loopback when none is set and the bind is loopback).
    const denied = apiGate(req, url.pathname) || writeGate(req, route);
    if (denied) return send(res, denied[0], denied[1]);

    if (parsed.space === null) {
      if (req.method === "POST") {
        const body = await readJson(req);
        return send(res, 201, spaces.create({ name: body?.name }));
      }
      if (req.method === "GET") return send(res, 200, { spaces: spaces.list() });
      return send(res, 405, { error: "method not allowed", route });
    }
    if (!spaces.get(parsed.space)) return send(res, 404, NOT_FOUND);

    if (parsed.admin) {
      const { rest } = parsed;
      if (rest.length === 1 && req.method === "POST") {
        const body = await readJson(req);
        return send(res, 201, spaces.addKey(parsed.space, body || {}));
      }
      if (rest.length === 1 && req.method === "GET") {
        return send(res, 200, { space: parsed.space, keys: spaces.get(parsed.space).keys });
      }
      if (rest.length === 2 && req.method === "DELETE") {
        if (!spaces.revokeKey(parsed.space, rest[1])) return send(res, 404, NOT_FOUND);
        return send(res, 200, { space: parsed.space, key_id: rest[1], revoked: true });
      }
      return send(res, 404, NOT_FOUND);
    }
    return dispatchSpaceRoute(req, res, url, parsed, { space: parsed.space, admin: true });
  };

  // Routes a space key (or the operator) may call inside one space. Later
  // stories (pp-02..pp-05) add theirs here; `grant` is what they check
  // levels against.
  async function dispatchSpaceRoute(req, res, url, parsed, grant) {
    const links = parsed.rest.length === 1 && parsed.rest[0] === "links";
    // writeGate permits loopback when unconfigured. Links require explicit credentials.
    if (links && grant.admin && !adminToken) {
      return send(res, 403, { error: "admin token required" });
    }
    if (links || parsed.rest[0] === "people") {
      res.setHeader("Cache-Control", "no-store");
      let body;
      if (req.method === "POST" || req.method === "PUT" || (links && req.method === "DELETE")) {
        body = await readJson(req);
        // Revocation can happen while the body is streaming.
        if (!grant.admin && !spaces.resolveKey(bearerOf(req))) {
          return send(res, 401, { error: "unknown or revoked space key", code: "space_key_invalid" });
        }
      }
      const dir = spaces.dirOf(grant.space);
      // mn-04: a space the layer file names as a links layer takes that
      // layer's link kinds (any pair of them) and records the writer, which
      // must be one the layer names. Other spaces (Cardea) are unchanged.
      const spaceName = spaces.get(grant.space)?.name;
      const layer = links && layerFile
        ? layerFile.layers.find((l) => l.store === "spaces" && l.space === spaceName) || null
        : null;
      const writer = layer ? requestWriter(req, body) : "";
      if (layer && req.method !== "GET" && !layer.writers.includes(writer)) {
        return send(res, 403, {
          error: writer
            ? `writer ${JSON.stringify(writer)} may not write layer ${layer.name} (writers: ${layer.writers.join(", ")})`
            : `layer ${layer.name} needs a writer (body "writer" or X-Mnemosyne-Writer); allowed: ${layer.writers.join(", ")}`,
          code: writer ? "writer_not_allowed" : "writer_required",
          layer: layer.name,
        });
      }
      // Serialize changes and forget across async embedding/Qdrant calls in this space.
      const current = () => grant.admin || spaces.resolveKey(bearerOf(req));
      const run = async () => {
        if (!current()) return [401, { error: "revoked key" }];
        const backend = { ...vectors, remote: vectors.forSpace(grant.space), current };
        return peopleRequest(dir, grant, req.method, parsed.rest, url.searchParams, body, backend, layer, writer || null);
      };
      const task = (queues.get(dir) ?? Promise.resolve()).then(run, run);
      queues.set(dir, task);
      try {
        const [status, result] = await task;
        if (!current()) return send(res, 401, { error: "revoked key" });
        return send(res, status, result);
      } finally {
        if (queues.get(dir) === task) queues.delete(dir);
      }
    }
    const sub = parsed.rest.join("/");
    if (sub === "whoami" && req.method === "GET") return send(res, 200, grant);
    return send(res, 404, NOT_FOUND);
  }
}
