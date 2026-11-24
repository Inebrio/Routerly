import { kindFromId, type ModelKind, type ProviderConnection } from '@routerly/shared';
import { connectionEndpoint } from './resolve.js';

// The models a provider says it serves (ROUT-862). The catalog only enriches these; it never decides what exists.

export type UpstreamListErrorCode =
  'upstream_unreachable' | 'upstream_unauthorized' | 'upstream_invalid_response' | 'connection_listing_unsupported';

export class UpstreamListError extends Error {
  constructor(readonly code: UpstreamListErrorCode, message: string) { super(message); }
}

export interface UpstreamModel {
  /** Id as the provider returns it, usable as `upstreamModelId`. */
  id: string;
  ownedBy?: string;
  /** Kind from the id family rules; capabilities of the catalog refine it where the entry is known. */
  kind: ModelKind | undefined;
}

/** Providers with no model-list endpoint the gateway can call with the connection's key. */
const UNSUPPORTED = new Set(['anthropic-oauth', 'openai-oauth', 'anthropic-web', 'azure-openai', 'bedrock', 'vertex']);

export const listingSupported = (c: ProviderConnection): boolean => !UNSUPPORTED.has(c.providerId);

/** Id as compared with the catalog: Gemini `models/` prefix and Ollama `:latest` tag are not part of the model. */
export const normalizeUpstreamId = (id: string): string => id.replace(/^models\//, '').replace(/:latest$/, '');

const TTL_MS = 10 * 60_000;
const cache = new Map<string, { at: number; models: UpstreamModel[] }>();

/** Drops the cached list of one connection (or all): after a sync, a connection edit or an explicit refresh. */
export function invalidateUpstreamModels(connectionId?: string): void {
  if (connectionId === undefined) cache.clear(); else cache.delete(connectionId);
}

async function getJson(url: string, headers: Record<string, string>): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
  } catch (err) {
    throw new UpstreamListError('upstream_unreachable', `Cannot reach ${url.replace(/\?.*$/, '')}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (res.status === 401 || res.status === 403) {
    throw new UpstreamListError('upstream_unauthorized', `The upstream rejected the connection's key (HTTP ${res.status})`);
  }
  const body = res.ok ? await res.json().catch(() => undefined) : undefined;
  if (body === undefined) {
    throw new UpstreamListError('upstream_invalid_response', `The upstream did not return a model list (HTTP ${res.status})`);
  }
  return body;
}

/** Endpoints the adapters assume when a connection has none; the list must call the same host. */
const ADAPTER_DEFAULTS: Record<string, string> = {
  openai: 'https://api.openai.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
  mistral: 'https://api.mistral.ai/v1',
  ollama: 'http://localhost:11434/v1',
};

async function fetchList(c: ProviderConnection): Promise<UpstreamModel[]> {
  const base = (connectionEndpoint(c) ?? ADAPTER_DEFAULTS[c.providerId] ?? '').replace(/\/+$/, '');
  if (!base) throw new UpstreamListError('connection_listing_unsupported', 'This connection has no endpoint to list models from');
  const apiKey = typeof c.credentials?.apiKey === 'string' ? c.credentials.apiKey : '';
  const out: UpstreamModel[] = [];
  if (c.providerId === 'anthropic') {
    const headers = { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' };
    let after = '';
    for (let page = 0; page < 20; page++) {
      const body = await getJson(`${base}/v1/models?limit=100${after ? `&after_id=${encodeURIComponent(after)}` : ''}`, headers) as
        { data?: { id?: unknown }[]; has_more?: boolean; last_id?: string };
      if (!Array.isArray(body.data)) throw new UpstreamListError('upstream_invalid_response', 'The upstream did not return an Anthropic-style model list');
      for (const m of body.data) if (typeof m.id === 'string' && m.id) out.push({ id: m.id, kind: kindFromId(m.id) });
      if (!body.has_more || !body.last_id) break;
      after = body.last_id;
    }
    return out;
  }
  const body = await getJson(`${base}/models`, apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) as { data?: unknown };
  if (!Array.isArray(body.data)) throw new UpstreamListError('upstream_invalid_response', 'The upstream did not return an OpenAI-style model list');
  for (const m of body.data as { id?: unknown; owned_by?: unknown }[]) {
    if (typeof m.id !== 'string' || !m.id) continue;
    out.push({ id: m.id, ...(typeof m.owned_by === 'string' ? { ownedBy: m.owned_by } : {}), kind: kindFromId(m.id) });
  }
  return out;
}

/**
 * The models the provider offers for this connection, cached 10 minutes per connection.
 * Throws UpstreamListError: callers must never read a failure as "the provider offers nothing".
 */
export async function listUpstreamModels(c: ProviderConnection, opts: { refresh?: boolean } = {}): Promise<UpstreamModel[]> {
  if (!listingSupported(c)) {
    throw new UpstreamListError('connection_listing_unsupported', `The provider "${c.providerId}" has no model list the gateway can read`);
  }
  const hit = cache.get(c.id);
  if (hit && !opts.refresh && Date.now() - hit.at < TTL_MS) return hit.models;
  const models = await fetchList(c);
  cache.set(c.id, { at: Date.now(), models });
  return models;
}
