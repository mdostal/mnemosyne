// instance.mjs — PANT-2174 (mnemosyne#75): one Mnemosyne instance = one home
// directory + one HTTP port.
//
// Resolves the instance settings from CLI flags and env (flags win):
//
//   --home <dir>               MNEMOSYNE_HOME             state root (see below)
//   --host <addr>              MNEMOSYNE_HOST             bind address (default 127.0.0.1)
//   --port <n>                 MNEMOSYNE_PORT, then PORT  bind port (default 8477; 0 = OS-assigned)
//   --collection-prefix <p>    MNEMOSYNE_COLLECTION_PREFIX  prefix for new vector collections
//
// With no home set, nothing changes: every path keeps its historical default
// (~/.config/swarm-memory/config.toml, ~/.local/share/mnemosyne/notes,
// ~/.mnemosyne/personas, ...). With a home set, every piece of state lives
// under it and the global defaults are never read or written:
//
//   <home>/config.toml         swarm-memory config (scope -> collection map)
//   <home>/graph.sqlite        swarm-memory graph DB
//   <home>/vectors/            embedded vector store (PANT-2175), when the
//                              instance uses MNEMOSYNE_VECTOR_BACKEND=embedded
//   <home>/notes/              remember() note files
//   <home>/personas/, persona-drafts/, level0-rules.md, org-tree.yaml
//   <home>/vault/, enterprise/ meta/enterprise layer stores
//   <home>/hive/kg.sqlite, hive/memories/  hive-memory layer
//   <home>/logs/mnemosyne.log  copy of the server's console output
//   <home>/instance.json       runtime discovery file, present while the server runs
//
// The paths reach the rest of the code base (engine.mjs, the TypeScript
// layers, child processes such as bin/mnemosyne-reconcile) through env vars:
// applyInstanceEnv() fills in the ones the operator has not set explicitly.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { isLoopbackHost } from "./api-auth.mjs";
import { resolveVectorBackend, vectorsDir } from "./embedded/config.mjs";

export const DEFAULT_PORT = 8477;
export const DEFAULT_HOST = "127.0.0.1";
// Multica's frontend owns 127.0.0.1:3000. Never a default; warned about when chosen.
export const RESERVED_PORTS = new Set([3000]);
export const INSTANCE_FILE = "instance.json";
export const INSTANCE_ID_FILE = "instance-id";

const PREFIX_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;

const FLAGS = {
  "--home": "home",
  "--host": "host",
  "--port": "port",
  "--collection-prefix": "collectionPrefix",
};

function usageError(message) {
  return Object.assign(new Error(message), { usage: true });
}

/** Parses the instance flags out of argv (`--flag value` or `--flag=value`); other args are ignored. */
export function parseInstanceArgs(argv = []) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i]);
    const eq = arg.indexOf("=");
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const key = FLAGS[flag];
    if (!key) continue;
    let value;
    if (eq !== -1) {
      value = arg.slice(eq + 1);
    } else {
      value = argv[i + 1];
      if (value === undefined || String(value).startsWith("--")) throw usageError(`${flag} needs a value`);
      i++;
    }
    out[key] = String(value);
  }
  return out;
}

function parsePort(raw, source) {
  const text = String(raw).trim();
  if (!/^\d+$/.test(text) || Number(text) > 65535) {
    throw usageError(`${source}: '${raw}' is not a port (0-65535; 0 picks a free one)`);
  }
  return Number(text);
}

function nonEmpty(v) {
  return v !== undefined && v !== null && String(v).trim() !== "";
}

/**
 * The effective instance settings. Pure: reads only `argv` and `env`.
 * `home` is null when neither --home nor MNEMOSYNE_HOME is set.
 */
export function resolveInstance({ argv = [], env = process.env, cwd = process.cwd() } = {}) {
  const flags = parseInstanceArgs(argv);

  const rawHome = nonEmpty(flags.home) ? flags.home : nonEmpty(env.MNEMOSYNE_HOME) ? env.MNEMOSYNE_HOME : null;
  const home = rawHome ? path.resolve(cwd, String(rawHome).trim()) : null;

  const host = nonEmpty(flags.host)
    ? flags.host.trim()
    : nonEmpty(env.MNEMOSYNE_HOST)
      ? String(env.MNEMOSYNE_HOST).trim()
      : DEFAULT_HOST;

  let port = DEFAULT_PORT;
  if (nonEmpty(flags.port)) port = parsePort(flags.port, "--port");
  else if (nonEmpty(env.MNEMOSYNE_PORT)) port = parsePort(env.MNEMOSYNE_PORT, "MNEMOSYNE_PORT");
  else if (nonEmpty(env.PORT)) port = parsePort(env.PORT, "PORT");

  const rawPrefix = nonEmpty(flags.collectionPrefix)
    ? flags.collectionPrefix
    : nonEmpty(env.MNEMOSYNE_COLLECTION_PREFIX)
      ? env.MNEMOSYNE_COLLECTION_PREFIX
      : "";
  const collectionPrefix = String(rawPrefix).trim();
  if (collectionPrefix && !PREFIX_RE.test(collectionPrefix)) {
    throw usageError(
      `collection prefix '${collectionPrefix}' is invalid: start with a letter, then letters, digits, '-' or '_'`
    );
  }

  return { home, host, port, collectionPrefix, paths: home ? instancePaths(home) : null };
}

/** Every state path an instance with this home uses. */
export function instancePaths(home) {
  return {
    home,
    config: path.join(home, "config.toml"),
    graphDb: path.join(home, "graph.sqlite"),
    vectors: path.join(home, "vectors"),
    notes: path.join(home, "notes"),
    vault: path.join(home, "vault"),
    enterprise: path.join(home, "enterprise"),
    hiveKg: path.join(home, "hive", "kg.sqlite"),
    hiveMemories: path.join(home, "hive", "memories"),
    logs: path.join(home, "logs"),
    logFile: path.join(home, "logs", "mnemosyne.log"),
    instanceFile: path.join(home, INSTANCE_FILE),
    instanceIdFile: path.join(home, INSTANCE_ID_FILE),
  };
}

/**
 * PANT-4799: returns the persistent instance id stored in <home>/instance-id,
 * creating one on first start. Returns null when `home` is not set.
 */
export function ensureInstanceId(home) {
  if (!home) return null;
  mkdirSync(home, { recursive: true });
  const file = path.join(home, INSTANCE_ID_FILE);
  try {
    const existing = readFileSync(file, "utf8").trim();
    if (existing) return existing;
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  const id = randomUUID();
  try {
    writeFileSync(file, `${id}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
    return id;
  } catch (err) {
    if (err?.code === "EEXIST") return readFileSync(file, "utf8").trim();
    throw err;
  }
}

/**
 * Points the rest of the process (and its children) at the instance's state.
 * Only fills env vars the operator has not set, so an explicit
 * SWARM_MEMORY_CONFIG or MNEMOSYNE_NOTES_DIR still wins. Returns the names it set.
 */
export function applyInstanceEnv(instance, env = process.env) {
  const set = [];
  const put = (key, value) => {
    if (nonEmpty(env[key])) return;
    env[key] = value;
    set.push(key);
  };
  if (instance.home) {
    const p = instance.paths;
    // Always overwrite MNEMOSYNE_HOME: --home must win over an inherited env value.
    env.MNEMOSYNE_HOME = instance.home;
    put("SWARM_MEMORY_CONFIG", p.config);
    put("SWARM_MEMORY_GRAPH_DB", p.graphDb);
    put("MNEMOSYNE_NOTES_DIR", p.notes);
  }
  if (instance.collectionPrefix) env.MNEMOSYNE_COLLECTION_PREFIX = instance.collectionPrefix;
  env.MNEMOSYNE_HOST = instance.host;
  return set;
}

/**
 * Creates the home layout and, when the home has no config.toml yet, seeds one
 * whose collections all carry the instance's prefix. Without it, swarm-memory
 * would fall back to its global config and the new instance would read and
 * write the default instance's collections. Returns { seeded }.
 */
export function prepareHome(instance, env = process.env) {
  if (!instance.home) return { seeded: false, vectorBackend: resolveVectorBackend(env) };
  const p = instance.paths;
  for (const dir of [p.home, p.notes, p.logs]) mkdirSync(dir, { recursive: true });
  const configPath = env.SWARM_MEMORY_CONFIG || p.config;
  let seeded = null;
  if (configPath === p.config && !existsSync(p.config)) {
    const prefix = instance.collectionPrefix || `${path.basename(instance.home).replace(/[^A-Za-z0-9_-]/g, "_")}_`;
    const safePrefix = PREFIX_RE.test(prefix) ? prefix : `m_${prefix}`;
    writeFileSync(p.config, seedConfig(safePrefix), { encoding: "utf8", flag: "wx" });
    seeded = { config: p.config, prefix: safePrefix };
  }
  // PANT-2175: resolved after seeding, so a fresh home (seeded config, no
  // qdrant_url) lands on the embedded store. Creating <home>/vectors makes
  // that choice sticky for this home (see embedded/config.mjs).
  const homeEnv = { ...env, MNEMOSYNE_HOME: instance.home, SWARM_MEMORY_CONFIG: configPath };
  const vectorBackend = resolveVectorBackend(homeEnv);
  if (vectorBackend.backend === "embedded") mkdirSync(vectorsDir(homeEnv), { recursive: true });
  const instanceId = ensureInstanceId(instance.home);
  return seeded ? { seeded: true, ...seeded, vectorBackend, instanceId } : { seeded: false, vectorBackend, instanceId };
}

export function seedConfig(prefix) {
  return [
    "# Seeded by Mnemosyne for an isolated instance (PANT-2174).",
    "# With no qdrant_url this instance uses the embedded vector store in",
    "# <home>/vectors (PANT-2175); set qdrant_url (or MNEMOSYNE_VECTOR_BACKEND=qdrant)",
    "# to use a Qdrant via swarm-memory instead. Semantic recall needs an embedder:",
    "# MNEMOSYNE_EMBEDDING_PROVIDER=openai|ollama, or an [embedding] table here",
    "# (provider, model, base_url, api_key_env). The scope map below only names",
    "# this instance's own collections.",
    `default_scope = "personal"`,
    `fallback_collection = "${prefix}knowledge"`,
    "",
    "[scopes]",
    `personal = "${prefix}personal"`,
    "",
    "[ladder]",
    "",
  ].join("\n");
}

/** `name` with the instance's collection prefix, unless it already has it. */
export function prefixCollection(name, prefix = process.env.MNEMOSYNE_COLLECTION_PREFIX || "") {
  const n = String(name);
  if (!prefix || n.startsWith(prefix)) return n;
  return `${prefix}${n}`;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

/**
 * Refuses to start a second server on a home another live process is already
 * serving: two servers on one home would share note files and config writes.
 * A stale instance.json (its pid is gone) is ignored and later overwritten.
 */
export function assertHomeFree(instance) {
  if (!instance.home) return;
  let current;
  try {
    current = JSON.parse(readFileSync(instance.paths.instanceFile, "utf8"));
  } catch {
    return;
  }
  if (current && Number.isInteger(current.pid) && current.pid !== process.pid && isAlive(current.pid)) {
    throw usageError(
      `home ${instance.home} is already served by pid ${current.pid} on ${current.host}:${current.port}; ` +
        "give this instance its own --home"
    );
  }
}

function formatHost(host) {
  return host.includes(":") ? `[${host}]` : host;
}

/** The instance.json payload for a bound server. */
export function instanceRecord(instance, { port, authRequired, startedAt = new Date().toISOString() }) {
  const urlHost = instance.host === "0.0.0.0" || instance.host === "::" ? "127.0.0.1" : instance.host;
  return {
    ...(instance.id ? { instance_id: instance.id } : {}),
    pid: process.pid,
    host: instance.host,
    port,
    url: `http://${formatHost(urlHost)}:${port}`,
    home: instance.home,
    collection_prefix: instance.collectionPrefix || null,
    vector_backend: instance.vectorBackend || null,
    auth_required: authRequired,
    started_at: startedAt,
  };
}

/** Atomic write: a reader sees either no file or a complete one, never a partial one. */
export function writeInstanceFile(file, record) {
  const tmp = path.join(path.dirname(file), `.${INSTANCE_FILE}.tmp-${randomBytes(6).toString("hex")}`);
  writeFileSync(tmp, JSON.stringify(record, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, file);
}

/** Removes instance.json, but only when it still describes this process. */
export function removeInstanceFile(file) {
  try {
    const current = JSON.parse(readFileSync(file, "utf8"));
    if (current.pid !== process.pid) return false;
    unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

/** Whether a caller needs a token to reach the non-public routes. */
export function authRequired(host, apiToken) {
  return Boolean(apiToken) || !isLoopbackHost(host);
}

/** Copies every console line to <home>/logs/mnemosyne.log as well as stdout/stderr. */
export function teeConsoleToFile(file) {
  for (const level of ["log", "info", "warn", "error"]) {
    const original = console[level].bind(console);
    console[level] = (...args) => {
      original(...args);
      try {
        const line = args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ");
        appendFileSync(file, `${new Date().toISOString()} ${level} ${line}\n`);
      } catch {
        // Logging to the file must never take the server down.
      }
    };
  }
}

/**
 * Base URL of the MnemosyneClient API for in-repo CLIs: MNEMOSYNE_CLIENT_API_URL
 * when set (e.g. a legacy standalone bin/mnemosyne-client-api), else the
 * instance's /client mount on MNEMOSYNE_URL, MNEMOSYNE_PORT or PORT.
 */
export function defaultClientApiUrl(env = process.env) {
  const explicit = String(env.MNEMOSYNE_CLIENT_API_URL || "").trim();
  if (explicit) return explicit.replace(/\/+$/, "");
  const port = nonEmpty(env.MNEMOSYNE_PORT) ? env.MNEMOSYNE_PORT : nonEmpty(env.PORT) ? env.PORT : DEFAULT_PORT;
  const base = String(env.MNEMOSYNE_URL || "").trim() || `http://127.0.0.1:${String(port).trim()}`;
  return `${base.replace(/\/+$/, "")}/client`;
}

export function warnReservedPort(port) {
  return RESERVED_PORTS.has(port)
    ? `[mnemosyne] WARNING: port ${port} is reserved for the Multica frontend on this host; pick another --port`
    : "";
}

// --- local-only instances (mnemosyne#101 mn-06) -----------------------------
//
// An instance marked local-only keeps every byte on this machine: it binds a
// loopback address and calls no hosted embedder or vector host. The mark is
// MNEMOSYNE_LOCAL_ONLY=1, or `local_only: true` in <home>/install.json (what
// `mnemosyne install --local-only` writes). Start stops (exit 2) and names
// what is not local, instead of quietly sending notes to a hosted embedder.

export const INSTALL_FILE = "install.json";

function truthy(v) {
  return /^(1|true|yes|on)$/i.test(String(v || "").trim());
}

/** <home>/install.json, or null when it is missing or unreadable. */
export function readInstallRecord(home) {
  if (!home) return null;
  try {
    return JSON.parse(readFileSync(path.join(home, INSTALL_FILE), "utf8"));
  } catch {
    return null;
  }
}

/** Whether this instance is marked local-only, and by what. */
export function localOnlyMark(home, env = process.env) {
  if (nonEmpty(env.MNEMOSYNE_LOCAL_ONLY)) {
    return truthy(env.MNEMOSYNE_LOCAL_ONLY) ? "MNEMOSYNE_LOCAL_ONLY" : null;
  }
  const rec = readInstallRecord(home);
  return rec && rec.local_only === true ? path.join(home, INSTALL_FILE) : null;
}

/** True when `url` points at this machine (a loopback host). A bad URL is not local. */
export function isLoopbackUrl(url) {
  try {
    const host = new URL(String(url)).hostname.replace(/^\[|\]$/g, "");
    return isLoopbackHost(host);
  } catch {
    return false;
  }
}

function origin(url) {
  try {
    return new URL(String(url)).origin;
  } catch {
    return "(unparseable URL)";
  }
}

/**
 * What keeps a local-only instance from being local: [] when it is local.
 * `embedding` is resolveEmbeddingConfig()'s result; `vectorHosts` are the
 * Qdrant URLs in play (only checked on the swarm backend). Messages name the
 * origin only, never a path or a key.
 */
export function localOnlyProblems({ host, embedding, vectorBackend, vectorHosts = [] }) {
  const problems = [];
  if (!isLoopbackHost(host)) problems.push(`it is bound to ${host}, not a loopback address`);
  if (embedding && embedding.provider && embedding.provider !== "none" && !isLoopbackUrl(embedding.baseUrl)) {
    problems.push(
      `the ${embedding.provider} embedder at ${origin(embedding.baseUrl)} is hosted ` +
        "(use a local one such as ollama at http://127.0.0.1:11434, or MNEMOSYNE_EMBEDDING_PROVIDER=none)"
    );
  }
  if (vectorBackend === "swarm") {
    for (const url of vectorHosts.filter(nonEmpty)) {
      if (!isLoopbackUrl(url)) problems.push(`the vector host at ${origin(url)} is not on this machine`);
    }
  }
  return problems;
}

/** Throws a usage error (exit 2 at start) when a local-only instance is not local. */
export function assertLocalOnly(instance, { env = process.env, embedding, vectorHosts } = {}) {
  const mark = localOnlyMark(instance.home, env);
  if (!mark) return null;
  const problems = localOnlyProblems({ host: instance.host, embedding, vectorBackend: instance.vectorBackend, vectorHosts });
  if (problems.length) {
    throw usageError(`this instance is marked local-only (${mark}) but ${problems.join("; and ")}; refusing to start`);
  }
  return mark;
}
