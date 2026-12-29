// api-auth.mjs: network and read auth for the Mnemosyne HTTP surface (PANT-1398).
//
// Before this, src/server.mjs called server.listen(PORT) with no host, so the
// service answered on every interface (lsof showed *:8477) and anyone on the
// local network could call /recall, /grep, /note and the graph routes.
//
// Now:
// - The server binds MNEMOSYNE_HOST, default 127.0.0.1. A container that
//   other containers reach by name sets MNEMOSYNE_HOST=0.0.0.0 explicitly.
// - Every route except GET /health, GET /healthz and the static /ui shell
//   needs `Authorization: Bearer <token>`. The token comes from the local
//   vault (Portunus), injected either as MNEMOSYNE_API_TOKEN or as a file
//   named by MNEMOSYNE_API_TOKEN_FILE. MNEMOSYNE_ADMIN_TOKEN is accepted too,
//   since it already authorizes strictly more.
// - With no API token configured, only loopback callers get past the gate
//   (403 otherwise), so a standalone install still works and a deployment
//   that binds 0.0.0.0 but forgot the token fails closed.
// - PANT-2074: a loopback socket is not a local caller when the request came
//   through a reverse proxy on the same host (Tailscale serve, nginx, Caddy:
//   SERVICE.md's tailnet route is hive:8448 -> 127.0.0.1:8477). The proxy
//   connects from 127.0.0.1, so every tailnet caller looked like loopback and
//   was served with no token. A request carrying a forwarding header is now
//   treated as remote. A plain TCP forwarder adds no header, so a deployment
//   that sits behind one must still set the token; the server warns at start
//   whenever no token is set.
// - PANT-2074: bound to a non-loopback interface (MNEMOSYNE_HOST=0.0.0.0 in
//   a container), the source address is not trusted at all. Container NAT,
//   rootlessport/pasta and TCP forwarders can make remote callers arrive from
//   127.0.0.1, so with no token every non-public route answers 403, loopback
//   included, and the write gate (no admin token) refuses every caller too.
//
// Clients resolve the token the same way (readApiToken) and send it on every
// request; see hooks/lib/mnemo-client.mjs and bin/mnemosyne-skill-helper.mjs.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { timingSafeEqual } from "node:crypto";

export const DEFAULT_HOST = "127.0.0.1";

// mn-06 (mnemosyne#101): `mnemosyne install` keeps an instance's tokens in
// <home>/secrets/api-token and <home>/secrets/admin-token (mode 0600). With
// nothing in the env, the server and every in-repo client that knows the home
// (MNEMOSYNE_HOME) read them from there, so the installed service and its
// clients agree without the token ever being typed or printed.
export const SECRETS_DIR = "secrets";
export const TOKEN_FILES = Object.freeze({ api: "api-token", admin: "admin-token" });

/** <home>/secrets/<kind>-token, or "" with no home. */
export function homeTokenPath(home, kind) {
  const h = String(home || "").trim();
  return h ? join(h, SECRETS_DIR, TOKEN_FILES[kind]) : "";
}

function readTokenFile(file, envName) {
  let token;
  try {
    token = readFileSync(file, "utf8").trim();
  } catch (e) {
    throw new Error(`${envName}=${file} could not be read: ${e.code || e.message}`);
  }
  if (!token) throw new Error(`${envName}=${file} is empty`);
  return token;
}

/** The home's token file for `kind`, or "" when it is missing or empty. */
function readHomeToken(env, kind) {
  const file = homeTokenPath(env.MNEMOSYNE_HOME, kind);
  if (!file) return "";
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}

/**
 * The API token from the environment: MNEMOSYNE_API_TOKEN, else the trimmed
 * contents of MNEMOSYNE_API_TOKEN_FILE, else <MNEMOSYNE_HOME>/secrets/api-token
 * when it exists (mn-06). Returns "" when none is set.
 * Throws when MNEMOSYNE_API_TOKEN_FILE is set but unreadable or empty: a
 * configured-but-missing token must not silently fall back to "no token".
 */
export function readApiToken(env = process.env) {
  const direct = String(env.MNEMOSYNE_API_TOKEN || "").trim();
  if (direct) return direct;
  const file = String(env.MNEMOSYNE_API_TOKEN_FILE || "").trim();
  if (file) return readTokenFile(file, "MNEMOSYNE_API_TOKEN_FILE");
  return readHomeToken(env, "api");
}

/**
 * The admin token: MNEMOSYNE_ADMIN_TOKEN, else MNEMOSYNE_ADMIN_TOKEN_FILE,
 * else <MNEMOSYNE_HOME>/secrets/admin-token when it exists (mn-06).
 * Throws when MNEMOSYNE_ADMIN_TOKEN_FILE is set but unreadable or empty.
 */
export function readAdminToken(env = process.env) {
  const direct = String(env.MNEMOSYNE_ADMIN_TOKEN || "").trim();
  if (direct) return direct;
  const file = String(env.MNEMOSYNE_ADMIN_TOKEN_FILE || "").trim();
  if (file) return readTokenFile(file, "MNEMOSYNE_ADMIN_TOKEN_FILE");
  return readHomeToken(env, "admin");
}

/** The host to bind: MNEMOSYNE_HOST, default 127.0.0.1. */
export function resolveHost(env = process.env) {
  return String(env.MNEMOSYNE_HOST || "").trim() || DEFAULT_HOST;
}

export function isLoopbackHost(host) {
  const h = String(host || "").trim().toLowerCase();
  return h === "localhost" || h === "::1" || /^127\./.test(h) || /^::ffff:127\./.test(h);
}

export function isLoopbackAddress(address) {
  const a = String(address || "");
  return a === "::1" || /^(::ffff:)?127\./.test(a);
}

/**
 * Headers a reverse proxy adds on the way in. Their presence means the socket
 * peer is the proxy, not the caller, so its loopback address proves nothing.
 * Tailscale serve sends X-Forwarded-For plus Tailscale-User-* identity headers.
 */
export const PROXY_HEADERS = [
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-real-ip",
  "via",
  "tailscale-user-login",
];

export function isProxiedRequest(req) {
  return PROXY_HEADERS.some((h) => req.headers[h] !== undefined);
}

/**
 * The default local-peer check for the no-token case: a loopback socket that
 * did not come through a proxy.
 */
export function isDirectLoopbackPeer(req) {
  return isLoopbackAddress(req.socket.remoteAddress) && !isProxiedRequest(req);
}

/** Never a local caller: the check used when the source address is not trusted. */
export function noLocalPeer() {
  return false;
}

/**
 * The local-peer check for the no-token case, given the bind host. Bound to
 * loopback, a bare loopback socket is local (a standalone install). Bound to
 * anything else (0.0.0.0, ::, a LAN or bridge address), the source address is
 * not trusted at all: container NAT, rootlessport/pasta and port forwarders
 * can deliver remote callers from a loopback address, so every non-public
 * route needs the token and, with none set, answers 403 (PANT-2074).
 */
export function localPeerCheck(host) {
  return isLoopbackHost(host) ? isDirectLoopbackPeer : noLocalPeer;
}

/**
 * The startup warning for the effective auth setup, or "" when the API token
 * is set. Loud on purpose: with no token, the only thing between the network
 * and every memory read is the source address.
 */
export function noTokenWarning(host) {
  const rule = "=".repeat(78);
  const lines = isLoopbackHost(host)
    ? [
        "[mnemosyne] WARNING: MNEMOSYNE_API_TOKEN is not set; only loopback callers are served.",
        "[mnemosyne] A reverse proxy or port forwarder on this host makes remote callers look",
        "[mnemosyne] like loopback. Set MNEMOSYNE_API_TOKEN (or MNEMOSYNE_API_TOKEN_FILE) before",
        "[mnemosyne] exposing this port through anything.",
      ]
    : [
        `[mnemosyne] WARNING: bound to ${host} but MNEMOSYNE_API_TOKEN is not set; every caller gets 403.`,
        "[mnemosyne] On a non-loopback bind the source address is not trusted (NAT and port",
        "[mnemosyne] forwarders look like loopback), so every route but /health, /healthz and /ui",
        "[mnemosyne] is refused, loopback included, until the token is set.",
        "[mnemosyne] Set MNEMOSYNE_API_TOKEN (or MNEMOSYNE_API_TOKEN_FILE) here and in every client.",
      ];
  return [rule, ...lines, rule].join("\n");
}

/** Constant-time check of `Authorization: Bearer <token>` against `token`. */
export function bearerMatches(req, token) {
  if (!token) return false;
  const header = String(req.headers.authorization || "");
  const m = /^Bearer\s+(.+)$/i.exec(header);
  if (!m) return false;
  const given = Buffer.from(m[1].trim());
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}

/**
 * Routes that need no token: the health probes (Salus/Argus and the desktop
 * sidecar poll them) and the static UI shell, which holds no memory data and
 * has to load before it can ask the operator for the token.
 */
export function isPublicRoute(method, pathname) {
  if (method !== "GET" && method !== "HEAD") return false;
  return pathname === "/health" || pathname === "/healthz" || pathname === "/ui" || pathname.startsWith("/ui/");
}

/**
 * Builds the gate. Returns null when the request may proceed, else
 * [status, body]. `isLocalPeer(req)` decides loopback for the no-token case.
 */
export function createApiGate({ apiToken, adminToken, isLocalPeer }) {
  return function apiGate(req, pathname) {
    if (isPublicRoute(req.method, pathname)) return null;
    const route = `${req.method} ${pathname}`;
    if (apiToken) {
      if (bearerMatches(req, apiToken) || bearerMatches(req, adminToken)) return null;
      return [
        401,
        {
          error: "missing or wrong API token (Authorization: Bearer <MNEMOSYNE_API_TOKEN>)",
          code: "api_token_required",
          route,
        },
      ];
    }
    if (isLocalPeer(req)) return null;
    return [
      403,
      {
        error: "non-loopback callers are refused until MNEMOSYNE_API_TOKEN is set; then send it as a Bearer token",
        code: "api_token_not_configured",
        route,
      },
    ];
  };
}

/**
 * The Authorization header an in-repo client sends to src/server.mjs: the
 * admin token when this process holds it (it passes both the read gate and
 * the write gate, and a request carries only one Authorization header), else
 * the API token, else nothing. Never throws: a hook must not crash on a bad
 * token file; the server's 401/403 names what is missing.
 */
export function clientAuthHeader(env = process.env) {
  let token = "";
  try {
    token = readAdminToken(env);
  } catch {
    token = "";
  }
  if (!token) {
    try {
      token = readApiToken(env);
    } catch {
      token = "";
    }
  }
  return token ? { authorization: `Bearer ${token}` } : {};
}
