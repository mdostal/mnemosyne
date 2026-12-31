// Reconciliation needs exhaustive provenance, not ranked keyword hits.
// Read metadata only, including destination scopes of migrated notes.
import path from "node:path";
import { qdrantClient, qdrantConfig } from "../bin/mnemosyne-move-client-points.mjs";

export async function indexedNoteNames(collections, { client, signal } = {}) {
  const q = client || qdrantClient(await qdrantConfig(), (url, options) => fetch(url, {
    ...options,
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
  }));
  const names = new Set();
  for (const collection of new Set(collections)) {
    let offset;
    const seen = new Set();
    do {
      signal?.throwIfAborted();
      const page = await q.scroll(collection, {
        limit: 500,
        with_payload: ["source", "full_path"],
        with_vector: false,
        ...(offset === undefined ? {} : { offset }),
      });
      if (!Array.isArray(page?.points)) throw new Error(`invalid provenance page for ${collection}`);
      for (const point of page.points) {
        const payload = point.payload || {};
        if (typeof payload.source === "string") names.add(payload.source);
        if (typeof payload.full_path === "string") names.add(path.basename(payload.full_path));
      }
      offset = page.next_page_offset;
      if (offset != null) {
        const key = JSON.stringify(offset);
        if (seen.has(key)) throw new Error(`repeated provenance cursor for ${collection}`);
        seen.add(key);
      }
    } while (offset != null);
  }
  return names;
}
