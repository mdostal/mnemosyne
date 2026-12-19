// pantheon-client.mjs: Mnemosyne's client for Pantheon's core-api (PANT-1633).
//
// Mnemosyne's first core-api call site. Used by src/release-memory.mjs to
// subscribe to release/deploy events and to confirm each delivered event
// against core-api's own reads before anything is stored.
//
// Caller token (pantheon-v2 first-cut-trust t2). core-api refuses every write
// under /api/ (POST/PUT/PATCH/DELETE) without a known caller token. Mnemosyne
// is the `mnemosyne` entry in pantheon-v2's config/pantheon-callers.yaml: its
// token is the Portunus secret tagged
// `provider=pantheon,kind=caller-token,caller=mnemosyne`, and its own secrets
// dir is /pantheon-secrets/mnemosyne (a volume compose mounts only into
// mnemosyne and core-api). The token is fetched the sanctioned way, the same
// as ops-checker's src/caller-token.mjs: POST /api/secrets/inject (exempt from
// the guard) with a file target in that dir, then this module reads the value,
// deletes the file and keeps the token in memory only. It is never logged.
// A selector naming the operator token is refused before any request.
//
// Reads (GET /api/events, /api/deploy/*) need no token and are sent without.
//
// Env:
//   PANTHEON_API_URL               core-api base URL (compose: http://core-api:3012).
//                                  Unset: no client, and the release memory is off.
//   MNEMOSYNE_CALLER_TOKEN_TAGS    Portunus tag selector; default below.
//   PANTHEON_SECRETS_SHARED_DIR    the dir core-api injects into; default
//                                  /pantheon-secrets/mnemosyne.

import { randomUUID } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import { join } from "node:path";

/** The header core-api's guard reads a caller's token from (core/api/middleware/operator-token.ts). */
export const CALLER_TOKEN_HEADER = "x-pantheon-operator-token";
/** config/pantheon-callers.yaml `mnemosyne` token selector. */
export const DEFAULT_CALLER_TOKEN_TAGS = "provider=pantheon,kind=caller-token,caller=mnemosyne";
/** config/pantheon-callers.yaml `mnemosyne` inject dir. */
export const DEFAULT_SECRETS_DIR = "/pantheon-secrets/mnemosyne";
/** The key core-api writes the value under in the injected env file. */
export const INJECT_KEY = "PANTHEON_CALLER_TOKEN";

const DEFAULT_TIMEOUT_MS = 15_000;
const SELECTOR_TAG = /^[a-z][a-z0-9_-]*=[^,=\s]+$/;
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export class CallerTokenError extends Error {
  constructor(message) {
    super(message);
    this.name = "CallerTokenError";
  }
}

export class PantheonApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "PantheonApiError";
    this.status = status;
  }
}

/** core-api base URL from PANTHEON_API_URL, without a trailing slash; "" when unset. */
export function resolvePantheonApiUrl(env = process.env) {
  return String(env.PANTHEON_API_URL || "").trim().replace(/\/+$/, "");
}

/**
 * Checks a selector before it is sent: well formed, and never the operator
 * token's kind. Returns it trimmed; throws CallerTokenError otherwise.
 */
export function checkSelector(tags) {
  const parts = String(tags ?? "").split(",").map((tag) => tag.trim());
  if (parts.length === 0 || !parts.every((tag) => SELECTOR_TAG.test(tag))) {
    throw new CallerTokenError(`MNEMOSYNE_CALLER_TOKEN_TAGS "${tags}" is not a tag selector (key=value,key=value)`);
  }
  if (parts.includes("kind=operator-token")) {
    throw new CallerTokenError(
      `MNEMOSYNE_CALLER_TOKEN_TAGS "${tags}" names the operator token; Mnemosyne only uses its own caller token (${DEFAULT_CALLER_TOKEN_TAGS})`
    );
  }
  return parts.join(",");
}

/**
 * Returns { token(), refresh(), tags, dir }. token() resolves the cached token
 * or fetches one; refresh() drops the cache and fetches again. Both throw
 * CallerTokenError on failure; concurrent callers share one inject.
 * fetchImpl, readFileImpl, unlinkImpl and generateId are injectable for tests.
 */
export function createCallerTokenSource({
  baseUrl,
  env = process.env,
  fetchImpl = (...args) => globalThis.fetch(...args),
  readFileImpl = readFile,
  unlinkImpl = unlink,
  generateId = randomUUID,
} = {}) {
  const rawTags = env.MNEMOSYNE_CALLER_TOKEN_TAGS || DEFAULT_CALLER_TOKEN_TAGS;
  const dir = env.PANTHEON_SECRETS_SHARED_DIR || DEFAULT_SECRETS_DIR;
  const base = String(baseUrl ?? "").replace(/\/+$/, "");

  let cached = null;
  let inFlight = null;

  function fail(reason) {
    return new CallerTokenError(
      `Mnemosyne cannot get its Pantheon caller token (tags ${rawTags}, dir ${dir}): ${reason}. core-api refuses every write without it`
    );
  }

  async function lookup() {
    const tags = checkSelector(rawTags);
    const filePath = join(dir, `mnemosyne-caller-token-${generateId()}.env`);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
    try {
      let response;
      try {
        response = await fetchImpl(`${base}/api/secrets/inject`, {
          method: "POST",
          headers: { accept: "application/json", "content-type": "application/json" },
          body: JSON.stringify({ tags, target: "file", path: filePath, format: "env", key: INJECT_KEY }),
          signal: controller.signal,
        });
      } catch (err) {
        throw fail(`POST /api/secrets/inject failed: ${String(err?.message ?? err).split("\n")[0]}`);
      }
      if (!response.ok) {
        let message = `HTTP ${response.status}`;
        try {
          const parsed = JSON.parse(await response.text());
          if (parsed?.error) message = `HTTP ${response.status}: ${parsed.error}`;
        } catch {
          /* not JSON */
        }
        throw fail(`POST /api/secrets/inject answered ${message}`);
      }
      let content;
      try {
        content = String(await readFileImpl(filePath, "utf8"));
      } catch (err) {
        if (err?.code === "ENOENT") {
          throw fail(`core-api reported the inject done but ${filePath} does not exist (is the pantheon-secrets-mnemosyne volume mounted at ${dir}?)`);
        }
        throw fail(`could not read the injected file: ${err?.code ?? "error"}`);
      }
      const eq = content.indexOf("=");
      const value = eq === -1 ? "" : content.slice(eq + 1).trim();
      if (!value) throw fail("the injected file holds no value");
      return value;
    } finally {
      clearTimeout(timer);
      try {
        await unlinkImpl(filePath);
      } catch {
        /* usually ENOENT */
      }
    }
  }

  function fetchOnce() {
    if (!inFlight) {
      inFlight = lookup()
        .then((value) => {
          cached = value;
          return value;
        })
        .finally(() => {
          inFlight = null;
        });
    }
    return inFlight;
  }

  return Object.freeze({
    token: async () => cached ?? fetchOnce(),
    refresh: async () => {
      cached = null;
      return fetchOnce();
    },
    tags: rawTags,
    dir,
  });
}

/**
 * Thin JSON client: { get(path), post(path, body), baseUrl }. Writes carry the
 * caller token from `tokenSource`; a 401 on a write refreshes the token once
 * and retries (covers a rotation). Non-2xx answers throw PantheonApiError with
 * the status; network errors throw PantheonApiError with status 0.
 */
export function createPantheonClient({
  baseUrl,
  tokenSource = null,
  fetchImpl = (...args) => globalThis.fetch(...args),
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const base = String(baseUrl ?? "").replace(/\/+$/, "");
  if (!base) throw new Error("createPantheonClient: baseUrl is required");

  async function send(method, path, body, token) {
    const headers = { accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (token) headers[CALLER_TOKEN_HEADER] = token;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetchImpl(`${base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      throw new PantheonApiError(`core-api ${method} ${path} failed: ${String(err?.message ?? err).split("\n")[0]}`, 0);
    } finally {
      clearTimeout(timer);
    }
  }

  async function parse(method, path, res) {
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new PantheonApiError(`core-api ${method} ${path} answered ${res.status}: ${text.slice(0, 300)}`, res.status);
    }
    if (res.status === 204) return null;
    const text = await res.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      throw new PantheonApiError(`core-api ${method} ${path} answered non-JSON`, res.status);
    }
  }

  async function request(method, path, body) {
    const write = MUTATING_METHODS.has(method);
    if (write && !tokenSource) {
      throw new PantheonApiError(`core-api ${method} ${path}: no caller token source configured`, 0);
    }
    let token = write ? await tokenSource.token() : null;
    let res = await send(method, path, body, token);
    if (write && res.status === 401) {
      token = await tokenSource.refresh();
      res = await send(method, path, body, token);
    }
    return parse(method, path, res);
  }

  return Object.freeze({
    baseUrl: base,
    get: (path) => request("GET", path),
    post: (path, body) => request("POST", path, body),
  });
}
