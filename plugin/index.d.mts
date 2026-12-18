export type Owner = 'cardea' | 'rolodex' | 'gigradar' | 'personal';
export type Backend = 'markdown-file' | 'vector' | 'graphify' | 'hybrid' | 'fine-tuned-model';
export interface Layer {
  id: string;
  owner: Owner;
  description: string;
  isolationBoundary: string;
  whenToUse: { read: string[]; write: string[] };
  backend: Backend;
  exportable: boolean;
}
export interface Manifest {
  layers: Layer[];
}
export function validateManifest(manifest: unknown): manifest is Manifest;
export interface IndexAdapter {
  remember?(text: string, options: { tag: string }): Promise<{ ok: boolean; degraded?: unknown }>;
  recall(
    query: string,
  ): Promise<
    | { ok: false }
    | { ok: true; degraded?: boolean; hits: { content: string; provenance?: { source: string } }[] }
  >;
}
export interface Status {
  mode: 'local' | 'attached';
  degraded: boolean;
  skipped: Backend[];
}
export interface Write extends Status {
  key: string;
}
export interface Hit {
  content: string;
  also_matched: string[];
  provenance: {
    layer: string;
    source: string;
    chunk_span: null;
    index_timestamp: null;
    content_hash: string;
    embedder: null;
    retrieval_time: string;
  };
}
export interface Memory {
  remember(id: string, intent: string, content: string): Promise<Write>;
  recall(id: string, intent: string, query: string): Promise<Status & { hits: Hit[] }>;
  listLayers(): Layer[];
  validateIsolation(id: string, op: 'read' | 'write' | 'export', intent?: string): boolean;
  exportLayer(id: string): Promise<string[]>;
  importLayer(id: string, intent: string, docs: string[]): Promise<Write[]>;
}
export function createMemory(options: {
  root: string;
  manifest: Manifest;
  owner: Owner;
  isolationBoundary: string;
  connect?(options: {
    layer: Layer;
    directory: string;
    backend: Exclude<Backend, 'hybrid' | 'markdown-file'>;
  }): IndexAdapter | Promise<IndexAdapter>;
}): Memory;
