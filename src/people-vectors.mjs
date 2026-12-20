import { isIP } from "node:net";
import { readConfig, resolveEmbeddingConfig } from "./embedded/config.mjs";
import { createEmbedder } from "./embedded/embedding.mjs";

// Do not trust a DNS suffix (or follow redirects) for the local-only boundary.
function local(host) {
  if (host === "localhost" || host === "[::1]") return true;
  if (isIP(host) === 4) {
    const [a, b] = host.split(".").map(Number);
    return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
  }
  return /^\[f[cd][0-9a-f]{2}:/.test(host);
}

export function peopleVectors(config = readConfig()?.people ?? {}, override) {
  let endpoint;
  if (config.vector_url !== undefined) {
    const url = new URL(config.vector_url);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
        url.search || url.hash || (!local(url.hostname) && config.allow_remote_vectors !== true)) {
      throw new Error("people.vector_url requires local HTTP(S) or explicit people.allow_remote_vectors = true");
    }
    endpoint = url.href.replace(/\/+$/, "");
  }
  const cfg = resolveEmbeddingConfig();
  // An unrelated cloud embedding configuration must never receive people text.
  const embedder = override ?? (cfg.baseUrl && local(new URL(cfg.baseUrl).hostname) ? createEmbedder(cfg) : null);
  if (endpoint && !embedder) throw new Error("people.vector_url requires a local embedding provider");
  return { embedder, endpoint, forSpace: space => endpoint && qdrant(endpoint, space, config.api_key_env) };
}

function qdrant(endpoint, space, keyEnv) {
  const base = endpoint + "/collections/people_" + encodeURIComponent(space);
  async function request(method, path, body) {
    const res = await fetch(base + path, {
      method, redirect: "error", signal: AbortSignal.timeout(10000),
      headers: { "content-type": "application/json", ...(keyEnv && { "api-key": process.env[keyEnv] }) },
      body: JSON.stringify(body),
    });
    if (method === "GET" && res.status === 404) return null;
    if (!res.ok) throw new Error("people vector request failed");
    return (await res.json()).result;
  }
  const filter = person => ({ must: [{ key: "person", match: { value: person } }] });
  return {
    async put(points) {
      if (!await request("GET", "")) {
        await request("PUT", "", { vectors: { size: points[0].vector.length, distance: "Cosine" } });
      }
      await request("PUT", "/points?wait=true", { points });
    },
    async find(person, levels, vector, limit) {
      const scope = filter(person);
      if (levels) scope.must.push({ key: "level", match: { any: levels } });
      const result = await request("POST", "/points/query", { query: vector, filter: scope, limit });
      return result.points.map(p => p.id.replaceAll("-", ""));
    },
    async remove(person, point) {
      if (!await request("GET", "")) return 0;
      const scope = filter(person);
      if (point) scope.must.push({ has_id: [point] });
      const { count } = await request("POST", "/points/count", { filter: scope, exact: true });
      await request("POST", "/points/delete?wait=true", { filter: scope });
      return count;
    },
  };
}
