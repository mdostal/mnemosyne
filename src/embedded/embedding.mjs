// embedded/embedding.mjs — PANT-2175: text -> vector for the embedded backend.
//
// Two wire formats cover the providers people run:
//   openai  POST <base>/embeddings  {model, input:[...]}  -> {data:[{embedding, index}]}
//           (OpenAI itself, and any OpenAI-compatible server: LM Studio, vLLM,
//           llama.cpp server, LiteLLM, Together, ...)
//   ollama  POST <base>/api/embed   {model, input:[...]}  -> {embeddings:[[...]]}
//
// createEmbedder() returns null when embeddings are not usable (provider none,
// or provider openai against api.openai.com with no key); callers then run
// lexical-only and report why. A configured provider that fails at call time
// throws; callers turn that into a loud `degraded` marker, never a silent drop.

import { resolveEmbeddingConfig } from "./config.mjs";

const DEFAULT_TIMEOUT_MS = Number(process.env.MNEMOSYNE_EMBEDDING_TIMEOUT_MS || 30_000);
const BATCH_SIZE = 64;

/** Why embeddings are off for this config, or null when they are on. */
export function embeddingUnavailableReason(cfg) {
  if (!cfg || cfg.provider === "none") return "no embedding provider configured (MNEMOSYNE_EMBEDDING_PROVIDER)";
  if (cfg.provider === "openai" && !cfg.apiKey && /(^|\.)openai\.com/i.test(new URL(cfg.baseUrl).hostname)) {
    return "provider openai needs MNEMOSYNE_EMBEDDING_API_KEY (or OPENAI_API_KEY)";
  }
  return null;
}

async function postJson(url, body, headers, timeoutMs) {
  const res = await fetch(url, {
    method: "POST",
    redirect: "error",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`embedding request to ${url} failed: HTTP ${res.status} ${text.slice(0, 200)}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`embedding response from ${url} is not JSON: ${text.slice(0, 200)}`);
  }
}

function checkVectors(vectors, count, url) {
  if (!Array.isArray(vectors) || vectors.length !== count) {
    throw new Error(`embedding response from ${url} returned ${vectors?.length ?? 0} vectors for ${count} inputs`);
  }
  for (const v of vectors) {
    if (!Array.isArray(v) || v.length === 0 || v.some((x) => typeof x !== "number" || !Number.isFinite(x))) {
      throw new Error(`embedding response from ${url} has a malformed vector`);
    }
  }
  return vectors;
}

/**
 * The embedder for this config, or null when embeddings are off.
 * embedder.embed(texts) -> Promise<number[][]>; embedder.id is "<provider>:<model>".
 */
export function createEmbedder(cfg = resolveEmbeddingConfig(), { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (embeddingUnavailableReason(cfg)) return null;
  const { provider, model, baseUrl, apiKey } = cfg;
  const headers = apiKey ? { authorization: `Bearer ${apiKey}` } : {};

  async function embedBatch(texts) {
    if (provider === "ollama") {
      const url = `${baseUrl}/api/embed`;
      const out = await postJson(url, { model, input: texts }, headers, timeoutMs);
      return checkVectors(out.embeddings, texts.length, url);
    }
    const url = `${baseUrl}/embeddings`;
    const out = await postJson(url, { model, input: texts }, headers, timeoutMs);
    const data = Array.isArray(out.data) ? [...out.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)) : [];
    return checkVectors(
      data.map((d) => d.embedding),
      texts.length,
      url
    );
  }

  return {
    id: `${provider}:${model}`,
    provider,
    model,
    async embed(texts) {
      const out = [];
      for (let i = 0; i < texts.length; i += BATCH_SIZE) {
        out.push(...(await embedBatch(texts.slice(i, i + BATCH_SIZE))));
      }
      return out;
    },
  };
}
