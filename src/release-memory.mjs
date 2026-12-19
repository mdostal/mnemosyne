// release-memory.mjs: Mnemosyne remembers releases and deploys (PANT-1633, tb-08 consumer).
//
// At startup Mnemosyne subscribes to Pantheon's bus (POST /api/events/subscriptions,
// consumerId "mnemosyne-releases", idempotent: re-posting replaces it) for
// `release:published` and `deploy:succeeded`. The bus POSTs each matching L1Event
// envelope { type, payload, timestamp, source, correlationId } to
// POST /events/pantheon on Mnemosyne, and this module turns it into one memory in
// the product's scope:
//
//   "<product> <tag|sha> released|deployed at <time>: <title>"
//
// Deliveries are UNSIGNED (the bus sends only content-type), so nothing in the
// envelope is trusted on its own word. Before anything is stored:
//   1. the correlationId must be in core-api's event log (GET /api/events) with the
//      same type and timestamp: every bus emit is logged before it is delivered;
//   2. the fact itself must be in core-api's own state:
//      - deploy:succeeded: GET /api/deploy/history?repo= has a `deployed` outcome
//        for that repo, branch and toSha on one of the payload's services;
//      - release:published: GET /api/deploy/releases (gods.yaml) or
//        GET /api/deploy/registry `products[].latestRelease` lists that repo and tag.
//   The note is built from core-api's fields, not the envelope's.
//   Not in the event log -> 422, nothing stored (a forged POST).
//   Event logged but the release not yet visible (a webhook release reaches the bus
//   before the hourly ReleasesChecker reads it) -> 202, kept in memory and
//   re-checked; stored only once core-api lists it, dropped after the window.
//   core-api unreachable -> 503, so the bus's one retry gets another chance.
//
// A repeated correlationId (the bus retries once on 5xx) and a repeated fact
// (repo+tag, repo+service+toSha) are skipped. Both sets are in memory and
// bounded; a restart forgets them, which costs at most one duplicate note.

export const DEFAULT_CONSUMER_ID = "mnemosyne-releases";
export const DEFAULT_GOD = "mnemosyne";
export const DEFAULT_EVENTS_PATH = "/events/pantheon";
export const DEFAULT_CALLBACK_URL = `http://mnemosyne:8477${DEFAULT_EVENTS_PATH}`;
export const RELEASE_PUBLISHED = "release:published";
export const DEPLOY_SUCCEEDED = "deploy:succeeded";
export const RELEASE_EVENT_TYPES = Object.freeze([RELEASE_PUBLISHED, DEPLOY_SUCCEEDED]);

const SHA_RE = /^[0-9a-f]{7,64}$/i;
const SAFE_TEXT_RE = /[\u0000-\u001f\u007f]/g;

/** The subscription body Mnemosyne posts at every startup. */
export function subscriptionBody({ consumerId = DEFAULT_CONSUMER_ID, god = DEFAULT_GOD, callbackUrl = DEFAULT_CALLBACK_URL } = {}) {
  return { consumerId, god, eventTypes: [...RELEASE_EVENT_TYPES], callbackUrl };
}

/** One subscribe call. Resolves core-api's answer; throws PantheonApiError on failure. */
export async function subscribeToReleases(client, opts = {}) {
  return client.post("/api/events/subscriptions", subscriptionBody(opts));
}

/**
 * Subscribes now and, on failure, retries with backoff (core-api may start after
 * Mnemosyne). Timers are unref'd so they never hold the process open. Returns
 * { stop(), done } where `done` resolves true once subscribed, false when stopped.
 */
export function startReleaseSubscription(client, {
  logger = console,
  initialDelayMs = 5_000,
  maxDelayMs = 5 * 60_000,
  ...opts
} = {}) {
  let stopped = false;
  let timer = null;
  let resolveDone;
  const done = new Promise((resolve) => (resolveDone = resolve));
  let delay = initialDelayMs;

  async function attempt() {
    if (stopped) return;
    try {
      const body = subscriptionBody(opts);
      await subscribeToReleases(client, opts);
      logger.log?.(`[mnemosyne] subscribed to ${body.eventTypes.join(", ")} as ${body.consumerId} -> ${body.callbackUrl}`);
      resolveDone(true);
    } catch (err) {
      if (stopped) return;
      logger.warn?.(`[mnemosyne] release subscription failed (retrying in ${Math.round(delay / 1000)}s): ${err?.message ?? err}`);
      timer = setTimeout(attempt, delay);
      timer.unref?.();
      delay = Math.min(delay * 2, maxDelayMs);
    }
  }
  attempt();
  return {
    done,
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      resolveDone(false);
    },
  };
}

/** Loopback or a private-network address (the compose network). */
export function isPrivateNetworkPeer(address) {
  if (typeof address !== "string" || !address) return false;
  let addr = address.trim().toLowerCase();
  if (addr.startsWith("::ffff:")) addr = addr.slice(7);
  if (addr === "::1" || addr === "localhost") return true;
  const v4 = addr.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (v4.slice(1).some((p) => Number(p) > 255)) return false;
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  // IPv6 unique-local fc00::/7.
  return /^f[cd][0-9a-f]{2}:/.test(addr);
}

function clean(value, max = 200) {
  return String(value ?? "").replace(SAFE_TEXT_RE, " ").trim().slice(0, max);
}

function repoName(repo) {
  const parts = String(repo).split("/");
  return parts[parts.length - 1] || String(repo);
}

function short(sha) {
  return SHA_RE.test(String(sha ?? "")) ? String(sha).slice(0, 7) : clean(sha, 64);
}

/** The memory text. `kind` is "release" or "deploy"; fields come from core-api. */
export function formatNote(kind, fact) {
  if (kind === "release") {
    const url = fact.url ? ` (${fact.url})` : "";
    const sha = fact.sha ? ` at ${short(fact.sha)}` : "";
    return `${fact.product} ${fact.tag} released at ${fact.time}: ${fact.repo} published release ${fact.tag}${sha}${url}`;
  }
  const from = fact.fromSha ? `${short(fact.fromSha)}..` : "";
  return (
    `${fact.product} ${short(fact.toSha)} deployed at ${fact.time}: ` +
    `${fact.repo} ${fact.branch} ${from}${fact.toSha} deployed on service ${fact.service}`
  );
}

function tagUrl(repo, tag) {
  return `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`;
}

class Lru {
  constructor(max) {
    this.max = max;
    this.map = new Map();
  }
  has(key) {
    return this.map.has(key);
  }
  add(key) {
    this.map.delete(key);
    this.map.set(key, true);
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
  }
  delete(key) {
    this.map.delete(key);
  }
}

/**
 * Builds the delivery handler. `client` is a createPantheonClient (or null when
 * PANTHEON_API_URL is unset: every delivery then answers 503 and stores nothing).
 * `remember(text, scope, opts)` and `scopeMap()` are engine.mjs's.
 *
 * Returns { handle(envelope) -> Promise<{ status, body }>, recheckPending(), pendingCount(), stop() }.
 */
export function createReleaseMemory({
  client,
  remember,
  scopeMap,
  logger = console,
  fallbackScope = process.env.MNEMOSYNE_RELEASES_SCOPE || "",
  recheckMs = 10 * 60_000,
  pendingTtlMs = 2 * 60 * 60_000,
  maxPending = 200,
  maxSeen = 2_000,
  now = () => Date.now(),
  autoRecheck = true,
} = {}) {
  const seenCorrelation = new Lru(maxSeen);
  const seenFacts = new Lru(maxSeen);
  const inFlight = new Set();
  /** correlationId -> { envelope, firstSeen } for releases core-api has not listed yet. */
  const pending = new Map();
  let timer = null;

  function schedule() {
    if (!autoRecheck || timer || pending.size === 0) return;
    timer = setInterval(() => {
      recheckPending().catch((err) => logger.warn?.(`[mnemosyne] release re-check failed: ${err?.message ?? err}`));
    }, recheckMs);
    timer.unref?.();
  }

  function unschedule() {
    if (timer && pending.size === 0) {
      clearInterval(timer);
      timer = null;
    }
  }

  async function resolveScope(product, repo) {
    const m = await scopeMap();
    const scopes = m?.scopes || {};
    const candidates = [product, String(product ?? "").toLowerCase(), repoName(repo), repoName(repo).toLowerCase()];
    for (const c of candidates) {
      if (c && Object.prototype.hasOwnProperty.call(scopes, c)) return c;
    }
    if (fallbackScope && Object.prototype.hasOwnProperty.call(scopes, fallbackScope)) return fallbackScope;
    return m?.default_scope && scopes[m.default_scope] ? m.default_scope : undefined;
  }

  function validate(envelope) {
    if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) return "body must be a JSON object";
    const { type, payload, timestamp, correlationId } = envelope;
    if (typeof type !== "string" || !type) return "type is required";
    if (typeof correlationId !== "string" || !correlationId.trim() || correlationId.length > 200) return "correlationId is required";
    if (typeof timestamp !== "string" || Number.isNaN(Date.parse(timestamp))) return "timestamp must be an ISO date";
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return "payload must be an object";
    return null;
  }

  /** Is this correlationId in core-api's event log with the same type and timestamp? */
  async function eventLogged(envelope) {
    const data = await client.get("/api/events");
    const events = Array.isArray(data?.events) ? data.events : [];
    return events.some(
      (e) => e?.correlationId === envelope.correlationId && e?.type === envelope.type && e?.timestamp === envelope.timestamp
    );
  }

  async function confirmDeploy(envelope) {
    const p = envelope.payload;
    const repo = typeof p.repo === "string" ? p.repo : "";
    const toSha = typeof p.toSha === "string" ? p.toSha : "";
    const services = Array.isArray(p.services) ? p.services.filter((s) => typeof s === "string") : [];
    if (!repo || !toSha || services.length === 0) return { invalid: "deploy:succeeded payload needs repo, toSha and services" };
    const history = await client.get(`/api/deploy/history?repo=${encodeURIComponent(repo)}`);
    const outcomes = Array.isArray(history) ? history : [];
    const match = [...outcomes]
      .reverse()
      .find(
        (o) =>
          o?.toSha === toSha &&
          o?.result?.outcome === "deployed" &&
          services.includes(o?.service) &&
          (typeof p.branch !== "string" || o?.branch === p.branch)
      );
    if (!match) return null;
    return {
      kind: "deploy",
      factKey: `deploy|${String(match.repo).toLowerCase()}|${match.service}|${match.toSha}`,
      fact: {
        product: clean(match.service, 100) || repoName(match.repo),
        repo: clean(match.repo, 200),
        branch: clean(match.branch, 200),
        service: clean(match.service, 100),
        fromSha: typeof match.fromSha === "string" ? clean(match.fromSha, 64) : "",
        toSha: clean(match.toSha, 64),
        time: envelope.timestamp,
      },
      sourceRef: {
        branch: String(match.branch || "").trim() && !/\s/.test(match.branch) ? match.branch : "unknown",
        ...(SHA_RE.test(match.toSha) ? { commit_sha: match.toSha } : {}),
      },
    };
  }

  async function getOrNull(path) {
    try {
      return await client.get(path);
    } catch (err) {
      // 404: the route is not registered on this core-api (no releases checker).
      if (err?.status === 404) return null;
      throw err;
    }
  }

  async function confirmRelease(envelope) {
    const p = envelope.payload;
    const repo = typeof p.repo === "string" ? p.repo : "";
    const tag = typeof p.tag === "string" ? p.tag : "";
    if (!repo || !tag) return { invalid: "release:published payload needs repo and tag" };
    const sameRepo = (r) => typeof r === "string" && r.toLowerCase() === repo.toLowerCase();
    const [releases, registry] = await Promise.all([getOrNull("/api/deploy/releases"), getOrNull("/api/deploy/registry")]);

    const rel = (Array.isArray(releases) ? releases : []).find(
      (r) => sameRepo(r?.repo) && (r?.tag === tag || r?.fallback?.tag?.name === tag)
    );
    const prod = (Array.isArray(registry?.products) ? registry.products : []).find(
      (x) => sameRepo(x?.repo) && x?.latestRelease?.tag === tag
    );
    if (!rel && !prod) return null;

    const confirmedRepo = (prod?.repo || rel?.repo || repo).trim();
    const product = clean(prod?.product || rel?.name || repoName(confirmedRepo), 100);
    const publishedAt = (rel?.tag === tag && rel?.publishedAt) || prod?.latestRelease?.publishedAt || envelope.timestamp;
    return {
      kind: "release",
      factKey: `release|${confirmedRepo.toLowerCase()}|${tag}`,
      fact: {
        product,
        repo: clean(confirmedRepo, 200),
        tag: clean(tag, 120),
        // The envelope's sha and url are not used: core-api's reads do not carry the
        // sha, so it cannot be confirmed, and the tag URL is derived from repo + tag.
        url: tagUrl(confirmedRepo, tag),
        time: publishedAt,
      },
      sourceRef: { branch: /\s/.test(tag) ? "release" : tag },
    };
  }

  async function store(envelope, confirmed) {
    if (seenFacts.has(confirmed.factKey)) {
      seenCorrelation.add(envelope.correlationId);
      return { status: 200, body: { ok: true, duplicate: true, reason: "fact already remembered" } };
    }
    const text = formatNote(confirmed.kind, confirmed.fact);
    const scope = await resolveScope(confirmed.fact.product, confirmed.fact.repo);
    const result = await remember(text, scope, {
      tag: confirmed.kind,
      status: "confirmed",
      sourceRef: confirmed.sourceRef,
    });
    seenFacts.add(confirmed.factKey);
    seenCorrelation.add(envelope.correlationId);
    logger.log?.(`[mnemosyne] remembered ${confirmed.kind} ${confirmed.factKey} in scope ${scope ?? "(default)"}`);
    return { status: 201, body: { ok: true, stored: true, scope: scope ?? null, text, result: result ?? null } };
  }

  async function confirmAndStore(envelope) {
    const confirmed = envelope.type === DEPLOY_SUCCEEDED ? await confirmDeploy(envelope) : await confirmRelease(envelope);
    if (confirmed?.invalid) return { status: 400, body: { error: confirmed.invalid } };
    if (!confirmed) return null;
    return store(envelope, confirmed);
  }

  async function handle(envelope) {
    const problem = validate(envelope);
    if (problem) return { status: 400, body: { error: problem } };
    if (!RELEASE_EVENT_TYPES.includes(envelope.type)) {
      return { status: 200, body: { ok: true, ignored: true, reason: `not a ${RELEASE_EVENT_TYPES.join(" / ")} event` } };
    }
    const id = envelope.correlationId;
    if (seenCorrelation.has(id) || inFlight.has(id) || pending.has(id)) {
      return { status: 200, body: { ok: true, duplicate: true } };
    }
    if (!client) {
      return { status: 503, body: { error: "PANTHEON_API_URL is not set: Mnemosyne cannot confirm events, so it stores none" } };
    }
    inFlight.add(id);
    try {
      if (!(await eventLogged(envelope))) {
        logger.warn?.(`[mnemosyne] refused ${envelope.type} ${id}: not in core-api's event log`);
        return { status: 422, body: { error: "core-api has no such event; nothing stored" } };
      }
      const outcome = await confirmAndStore(envelope);
      if (outcome) return outcome;
      if (envelope.type === RELEASE_PUBLISHED && pending.size < maxPending) {
        pending.set(id, { envelope, firstSeen: now() });
        schedule();
        return { status: 202, body: { ok: true, pending: true, reason: "core-api has not listed this release yet; re-checking" } };
      }
      logger.warn?.(`[mnemosyne] refused ${envelope.type} ${id}: core-api does not confirm it`);
      return { status: 422, body: { error: "core-api does not confirm this event; nothing stored" } };
    } catch (err) {
      if (err?.name === "PantheonApiError") {
        return { status: 503, body: { error: `could not confirm with core-api: ${err.message}` } };
      }
      throw err;
    } finally {
      inFlight.delete(id);
    }
  }

  /** Re-checks parked releases; stores the confirmed, drops the expired. */
  async function recheckPending() {
    for (const [id, item] of [...pending]) {
      if (now() - item.firstSeen > pendingTtlMs) {
        pending.delete(id);
        logger.warn?.(`[mnemosyne] dropped ${item.envelope.type} ${id}: core-api never listed it`);
        continue;
      }
      try {
        const outcome = await confirmAndStore(item.envelope);
        if (outcome) pending.delete(id);
      } catch (err) {
        logger.warn?.(`[mnemosyne] re-check of ${id} failed: ${err?.message ?? err}`);
      }
    }
    unschedule();
  }

  return {
    handle,
    recheckPending,
    pendingCount: () => pending.size,
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
