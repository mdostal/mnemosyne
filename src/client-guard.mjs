// client-guard.mjs — PANT-2069: client memory never lands in Pantheon's shared
// `top` scope.
//
// `top` is injected into every Pantheon agent prompt, and Pantheon's tenant
// rule (pantheon-v2 core/tenants/client-memory.ts) lets only the pantheon
// client read or write it. Firefly Events (flayr) ticket notes kept landing
// there anyway: the Multica runtime's Stop hook runs post-remember.mjs with no
// scope, and resolveScope() fell through to `top` for flayr task dirs.
//
// detectClientMarker() says whether a write carries a client marker; the hook
// uses it to pick the client scope, and the server uses it to reroute a write
// to `top` into the client's scope (POST /remember) or reject it
// (POST /ingest, when the client scope isn't registered).
//
// Markers, strongest first. A body that only *mentions* FFE refs next to
// Pantheon (PANT-*) refs is Pantheon work about a client and stays put.
//   - explicit `client` field naming a known client
//   - tag `ffe-...` (post-remember tags notes `<ticket>-<status>`)
//   - source_ref.branch `ffe-<n>-...` (optionally `feat/ffe-...`)
//   - repo / cwd: a firefly-events GitHub slug, a client repo dir
//     (flayr, venues, game-library), a Multica task dir for an FFE ticket
//     (`.../ffe-1040-<hash>/workdir`) or the firefly-events workspace dir
//   - text: a `TICKET: FFE-<n>` stamp line (post-remember's header), a
//     github.com/firefly-events/ URL, or FFE refs with no PANT ref at all

export const SHARED_SCOPE = process.env.MNEMOSYNE_SHARED_SCOPE || "top";

// Client id -> its Mnemosyne scope and how to recognise its work.
export const CLIENTS = {
  "firefly-events": {
    scope: "firefly-events",
    ticketPrefix: "FFE",
    githubOwner: "firefly-events",
    repos: ["flayr", "venues", "game-library"],
    // Multica workspace dirs are `<name[:12]>-<id[:12]>`: "firefly-eve-14871c468817".
    workspaceDirRe: /^(?:[a-z]+-)?firefly-eve/i,
  },
};

const PANTHEON_REF_RE = /\bPANT-\d+\b/;

function ticketRe(prefix) {
  return new RegExp(`\\b${prefix}-\\d+\\b`, "i");
}

function pathSegments(value) {
  return String(value || "")
    .split(/[\\/]+/)
    .filter(Boolean)
    .map((s) => s.toLowerCase());
}

function repoMarker(client, value) {
  if (!value) return null;
  const raw = String(value).trim();
  const slug = raw
    .replace(/\.git$/i, "")
    .replace(/^git@github\.com:/i, "")
    .replace(/^https?:\/\/github\.com\//i, "")
    .toLowerCase();
  if (slug.startsWith(`${client.githubOwner}/`)) return `repo ${slug}`;
  const segs = pathSegments(raw);
  const ticketDir = new RegExp(`^${client.ticketPrefix}-\\d+(?:-|$)`, "i");
  for (const seg of segs) {
    if (client.repos.includes(seg)) return `repo dir ${seg}`;
    if (ticketDir.test(seg)) return `task dir ${seg}`;
    if (client.workspaceDirRe.test(seg)) return `workspace dir ${seg}`;
  }
  return null;
}

function textMarker(client, text) {
  const body = String(text || "");
  if (!body) return null;
  const stamp = new RegExp(`^TICKET:\\s*${client.ticketPrefix}-\\d+`, "im").exec(body);
  if (stamp) return `text stamp '${stamp[0].trim()}'`;
  if (body.toLowerCase().includes(`github.com/${client.githubOwner}/`)) return `text github.com/${client.githubOwner}/ url`;
  const ref = ticketRe(client.ticketPrefix).exec(body);
  if (ref && !PANTHEON_REF_RE.test(body)) return `text ref ${ref[0].toUpperCase()} (no PANT ref)`;
  return null;
}

/** True for a client's scope or one of its repo scopes (`<client>--<repo>`). */
export function isClientScope(scope) {
  const s = String(scope || "");
  return Object.values(CLIENTS).some((c) => s === c.scope || s.startsWith(`${c.scope}--`));
}

/**
 * detectClientMarker({text, tag, cwd, repo, sourceRef, client}) ->
 *   {client, scope, marker} | null
 */
export function detectClientMarker(input = {}) {
  const sourceRef = input.sourceRef || input.source_ref || {};
  const explicit = input.client ? String(input.client).trim().toLowerCase() : "";
  for (const [id, client] of Object.entries(CLIENTS)) {
    const hit = (marker) => ({ client: id, scope: client.scope, marker });
    if (explicit === id) return hit(`client ${id}`);
    const prefix = client.ticketPrefix.toLowerCase();
    if (input.tag && new RegExp(`^${prefix}-`, "i").test(String(input.tag))) return hit(`tag ${input.tag}`);
    if (sourceRef.branch && new RegExp(`(?:^|/)${prefix}-\\d+`, "i").test(String(sourceRef.branch))) {
      return hit(`branch ${sourceRef.branch}`);
    }
    for (const value of [input.repo, input.target_repo, input.cwd]) {
      const m = repoMarker(client, value);
      if (m) return hit(m);
    }
    const t = textMarker(client, input.text);
    if (t) return hit(t);
  }
  return null;
}

/**
 * Where a write may land. Writes to any scope but the shared one pass
 * through. A write to the shared scope that carries a client marker is
 * rerouted to the client's scope when the scope map has it, else rejected
 * (422) — never stored in `top`.
 *
 * Returns {scope, rerouted?: {from, to, client, marker}}.
 */
export async function guardSharedScopeWrite(input, scopeMap) {
  const scope = input.scope == null ? "" : String(input.scope).trim();
  if (scope !== SHARED_SCOPE) return { scope: input.scope };
  const found = detectClientMarker(input);
  if (!found) return { scope: input.scope };
  const m = await scopeMap();
  if (!m?.scopes || !Object.prototype.hasOwnProperty.call(m.scopes, found.scope)) {
    const err = new Error(
      `refusing a client write to the shared '${SHARED_SCOPE}' scope: ${found.marker} marks it as ${found.client} memory, ` +
        `and scope '${found.scope}' is not registered. Register it (POST /lanes) or write to a ${found.client} scope.`
    );
    err.status = 422;
    throw err;
  }
  return {
    scope: found.scope,
    rerouted: { from: SHARED_SCOPE, to: found.scope, client: found.client, marker: found.marker },
  };
}
