// embedded/config.mjs — PANT-2175 (mnemosyne#45): which vector backend this
// instance uses, where the embedded store lives, and how it embeds text.
//
//   MNEMOSYNE_VECTOR_BACKEND = embedded | qdrant | swarm
//
// `qdrant` and `swarm` are the same backend: Mnemosyne reaches Qdrant only
// through the `swarm-memory` CLI (src/engine.mjs). `embedded` is the
// in-process SQLite store under <MNEMOSYNE_HOME>/vectors/ (src/embedded/).
//
// Unset, the backend is resolved so existing installs keep working unchanged:
//
//   1. no MNEMOSYNE_HOME                       -> swarm (the Pantheon default)
//   2. qdrant_url in the instance's config.toml -> swarm (this home names a Qdrant)
//   3. <home>/vectors/ already exists          -> embedded (sticky against an
//                                                 inherited QDRANT_URL below)
//   4. QDRANT_URL in the env                   -> swarm
//   5. otherwise (a fresh standalone home)     -> embedded
//
// Embeddings (only used by the embedded backend):
//
//   MNEMOSYNE_EMBEDDING_PROVIDER  openai | ollama | none   (default none)
//   MNEMOSYNE_EMBEDDING_MODEL     default text-embedding-3-small / nomic-embed-text
//   MNEMOSYNE_EMBEDDING_BASE_URL  default https://api.openai.com/v1 / http://127.0.0.1:11434
//   MNEMOSYNE_EMBEDDING_API_KEY   bearer key for openai-compatible endpoints
//                                 (falls back to OPENAI_API_KEY for provider=openai)
//
// The same keys may sit in an [embedding] table of the instance's config.toml
// (provider, model, base_url, api_key_env); the env wins. With no provider the
// embedded backend runs lexical-only (SQLite FTS5 / BM25) and says so.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export const VECTOR_BACKENDS = ["embedded", "qdrant", "swarm"];
export const EMBEDDING_PROVIDERS = ["openai", "ollama", "none"];

const PROVIDER_DEFAULTS = {
  openai: { model: "text-embedding-3-small", baseUrl: "https://api.openai.com/v1" },
  ollama: { model: "nomic-embed-text", baseUrl: "http://127.0.0.1:11434" },
};

function nonEmpty(v) {
  return v !== undefined && v !== null && String(v).trim() !== "";
}

/** The swarm-memory config.toml this process reads (same resolution as engine.mjs). */
export function configPath(env = process.env) {
  if (nonEmpty(env.SWARM_MEMORY_CONFIG)) return String(env.SWARM_MEMORY_CONFIG);
  if (nonEmpty(env.MNEMOSYNE_HOME)) return path.join(path.resolve(env.MNEMOSYNE_HOME), "config.toml");
  return path.join(homedir(), ".config", "swarm-memory", "config.toml");
}

/** Directory of the embedded store: MNEMOSYNE_VECTORS_DIR, else <home>/vectors, else ~/.mnemosyne/vectors. */
export function vectorsDir(env = process.env) {
  if (nonEmpty(env.MNEMOSYNE_VECTORS_DIR)) return path.resolve(env.MNEMOSYNE_VECTORS_DIR);
  if (nonEmpty(env.MNEMOSYNE_HOME)) return path.join(path.resolve(env.MNEMOSYNE_HOME), "vectors");
  return path.join(homedir(), ".mnemosyne", "vectors");
}

function unquote(raw) {
  const v = raw.trim();
  if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) {
    return v.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  if (v.startsWith("'") && v.endsWith("'") && v.length >= 2) return v.slice(1, -1);
  return v;
}

function stripComment(line) {
  let inStr = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inStr) {
      if (c === "\\" && inStr === '"') i++;
      else if (c === inStr) inStr = null;
    } else if (c === '"' || c === "'") inStr = c;
    else if (c === "#") return line.slice(0, i);
  }
  return line;
}

function parseValue(raw) {
  const v = raw.trim();
  if (v.startsWith("[")) {
    const inner = v.replace(/^\[/, "").replace(/\]$/, "");
    return inner
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map(unquote);
  }
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  if (v === "true" || v === "false") return v === "true";
  return unquote(v);
}

/**
 * Minimal reader for the subset of TOML Mnemosyne's config.toml uses:
 * top-level `key = value` lines and flat `[table]` sections whose values are
 * strings, numbers, booleans or one-line string arrays. Not a full TOML parser.
 */
export function parseConfigToml(text) {
  const out = {};
  let table = out;
  for (const rawLine of String(text).split("\n")) {
    const line = stripComment(rawLine).trim();
    if (!line) continue;
    const header = /^\[([A-Za-z0-9_.-]+)\]$/.exec(line);
    if (header) {
      table = out;
      for (const part of header[1].split(".")) {
        if (typeof table[part] !== "object" || table[part] === null || Array.isArray(table[part])) table[part] = {};
        table = table[part];
      }
      continue;
    }
    const kv = /^("[^"]+"|[A-Za-z0-9_.-]+)\s*=\s*(.*)$/.exec(line);
    if (kv) table[unquote(kv[1])] = parseValue(kv[2]);
  }
  return out;
}

/** The parsed config.toml, or null when the file is missing or unreadable. */
export function readConfig(env = process.env) {
  try {
    return parseConfigToml(readFileSync(configPath(env), "utf8"));
  } catch {
    return null;
  }
}

/**
 * The effective vector backend and why it was picked.
 * Returns { backend: "embedded" | "swarm", requested, reason }.
 * @throws on an unknown MNEMOSYNE_VECTOR_BACKEND value (fail loud at startup).
 */
export function resolveVectorBackend(env = process.env) {
  const raw = nonEmpty(env.MNEMOSYNE_VECTOR_BACKEND) ? String(env.MNEMOSYNE_VECTOR_BACKEND).trim().toLowerCase() : "";
  if (raw) {
    if (!VECTOR_BACKENDS.includes(raw)) {
      throw Object.assign(
        new Error(`MNEMOSYNE_VECTOR_BACKEND='${env.MNEMOSYNE_VECTOR_BACKEND}' is not one of: ${VECTOR_BACKENDS.join(", ")}`),
        { usage: true }
      );
    }
    return { backend: raw === "embedded" ? "embedded" : "swarm", requested: raw, reason: "MNEMOSYNE_VECTOR_BACKEND" };
  }
  if (!nonEmpty(env.MNEMOSYNE_HOME)) {
    return { backend: "swarm", requested: null, reason: "no MNEMOSYNE_HOME: shared swarm-memory/Qdrant install" };
  }
  const cfg = readConfig(env);
  if (cfg && nonEmpty(cfg.qdrant_url)) {
    return { backend: "swarm", requested: null, reason: `qdrant_url is set in ${configPath(env)}` };
  }
  if (existsSync(vectorsDir(env))) {
    return { backend: "embedded", requested: null, reason: "the instance already has an embedded vector store" };
  }
  if (nonEmpty(env.QDRANT_URL)) {
    return { backend: "swarm", requested: null, reason: "QDRANT_URL is set" };
  }
  return { backend: "embedded", requested: null, reason: "standalone home with no Qdrant configured" };
}

export function isEmbeddedBackend(env = process.env) {
  return resolveVectorBackend(env).backend === "embedded";
}

/**
 * The embedding provider settings, or { provider: "none" } when embeddings
 * are not configured. Env wins over the config.toml [embedding] table.
 * @throws on an unknown provider name.
 */
export function resolveEmbeddingConfig(env = process.env, cfg = readConfig(env)) {
  const table = (cfg && typeof cfg.embedding === "object" && cfg.embedding) || {};
  const pick = (envKey, tableKey) =>
    nonEmpty(env[envKey]) ? String(env[envKey]).trim() : nonEmpty(table[tableKey]) ? String(table[tableKey]).trim() : "";

  const provider = (pick("MNEMOSYNE_EMBEDDING_PROVIDER", "provider") || "none").toLowerCase();
  if (!EMBEDDING_PROVIDERS.includes(provider)) {
    throw new Error(
      `embedding provider '${provider}' is not one of: ${EMBEDDING_PROVIDERS.join(", ")} (MNEMOSYNE_EMBEDDING_PROVIDER)`
    );
  }
  if (provider === "none") return { provider: "none", model: null, baseUrl: null, apiKey: null };

  const defaults = PROVIDER_DEFAULTS[provider];
  const model = pick("MNEMOSYNE_EMBEDDING_MODEL", "model") || defaults.model;
  const baseUrl = (pick("MNEMOSYNE_EMBEDDING_BASE_URL", "base_url") || defaults.baseUrl).replace(/\/+$/, "");
  const keyEnv = nonEmpty(table.api_key_env) ? String(table.api_key_env) : null;
  const apiKey =
    (nonEmpty(env.MNEMOSYNE_EMBEDDING_API_KEY) && String(env.MNEMOSYNE_EMBEDDING_API_KEY).trim()) ||
    (keyEnv && nonEmpty(env[keyEnv]) && String(env[keyEnv]).trim()) ||
    (provider === "openai" && nonEmpty(env.OPENAI_API_KEY) && String(env.OPENAI_API_KEY).trim()) ||
    null;
  return { provider, model, baseUrl, apiKey };
}

/**
 * PANT-4799: per-instance default min_score (0..1), or null when unset so
 * callers keep their existing defaults unchanged.
 * Resolution order: MNEMOSYNE_MIN_SCORE env > config.toml top-level min_score
 * > config.toml [embedding] min_score.
 * @throws usage error when set to a value outside [0, 1].
 */
export function resolveMinScore(env = process.env, cfg = readConfig(env)) {
  const table = (cfg && typeof cfg.embedding === "object" && cfg.embedding) || {};
  let raw = null;
  let source = null;
  if (nonEmpty(env.MNEMOSYNE_MIN_SCORE)) {
    raw = env.MNEMOSYNE_MIN_SCORE;
    source = "MNEMOSYNE_MIN_SCORE";
  } else if (cfg && nonEmpty(cfg.min_score)) {
    raw = cfg.min_score;
    source = "config.toml min_score";
  } else if (nonEmpty(table.min_score)) {
    raw = table.min_score;
    source = "config.toml [embedding].min_score";
  }
  if (raw === null) return null;
  const n = Number(String(raw).trim());
  if (!Number.isFinite(n) || n < 0 || n > 1) {
    throw Object.assign(new Error(`${source}: '${raw}' must be a number from 0 to 1`), { usage: true });
  }
  return n;
}
