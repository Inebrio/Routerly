/**
 * Wire-transparency helpers shared by the OpenAI-compatible adapters and the
 * OpenAI lane: which client headers reach the provider, which provider headers
 * reach the client.
 */

import type { CallSettings } from '@routerly/shared';

/** A compat decision taken for one call, reported to the call trace (ROUT-1057, ROUT-1127). */
export type CompatEvent =
  | {
    kind: 'thinking-disabled';
    /** `missing_reasoning`: a tool-call turn had no reasoning; `upstream_400_retry`: the provider refused it and the call was retried. */
    reason: 'missing_reasoning' | 'upstream_400_retry';
    modelId: string;
  }
  | {
    kind: 'effort-adjusted';
    /** `tools_unsupported`: the model takes no effort with tools, so it was changed before sending; `upstream_400_retry`: the provider refused it and the call was retried with `none`. */
    reason: 'tools_unsupported' | 'upstream_400_retry';
    modelId: string;
    /** The effort the client or router asked, absent when none was. */
    requested?: string;
    /** The effort sent, absent when the field was removed. */
    sent?: string;
  }
  /** Earlier turns sent with their reasoning (ROUT-1046): from the client, from the gateway's memory, or both. */
  | { kind: 'reasoning-passback'; modelId: string; source: 'client' | 'gateway' | 'both'; turns: number }
  /** Reasoning taken out of the history: the model has no thinking, or the provider refused the request with it. */
  | { kind: 'reasoning-removed'; modelId: string; reason: 'model_not_thinking' | 'upstream_refused' };

/** Per-call options an adapter may honour. Adapters that ignore them stay valid. */
export interface CallOptions {
  /** Client request headers to forward to the provider (already filtered). */
  headers?: Record<string, string>;
  /** Called with the provider's response headers (already filtered) once known. */
  onResponseHeaders?: (headers: Record<string, string>) => void;
  /**
   * Router-chosen call settings already gated for this model. The adapter writes effort /
   * verbosity in its own wire form; the output token cap arrives as the request's `max_tokens`.
   */
  callSettings?: CallSettings;
  /** Aborted when the caller no longer wants the answer (client gone); adapters cancel the upstream request. */
  signal?: AbortSignal;
  /** Receives the compat decisions of this call (set by the caller, emitted by withCompat). */
  onCompat?: (event: CompatEvent) => void;
  /** Written by withCompat when the reasoning mode was turned off for this call: no effort is written back. */
  thinkingDisabled?: boolean;
  /** Written by withCompat when it changed the effort of a call with tools (ROUT-1127); the adapter does not write the router's effort back. */
  effortAdjusted?: { requested?: string; sent?: string };
}

/**
 * Client headers never forwarded upstream: credentials (replaced by the
 * model's own key), connection-level headers owned by the HTTP stack, and
 * Routerly's own control headers.
 */
const DROP_REQUEST = new Set([
  'authorization', 'proxy-authorization', 'x-api-key', 'api-key', 'cookie',
  'host', 'content-length', 'content-type', 'accept-encoding',
  'connection', 'keep-alive', 'transfer-encoding', 'te', 'trailer', 'upgrade',
]);

export function forwardableRequestHeaders(
  incoming: Record<string, string | string[] | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(incoming)) {
    const lower = key.toLowerCase();
    if (value === undefined || DROP_REQUEST.has(lower) || lower.startsWith('x-routerly-')) continue;
    out[lower] = Array.isArray(value) ? value.join(', ') : value;
  }
  return out;
}

/** Provider response headers that describe the provider's own transfer, not the payload. */
const DROP_RESPONSE = new Set([
  'content-length', 'content-encoding', 'transfer-encoding', 'connection', 'keep-alive',
]);

export function forwardableResponseHeaders(headers: Headers | Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  const entries = typeof (headers as Headers).forEach === 'function'
    ? (cb: (v: string, k: string) => void) => (headers as Headers).forEach(cb)
    : (cb: (v: string, k: string) => void) => Object.entries(headers).forEach(([k, v]) => cb(v, k));
  entries((value, key) => {
    const lower = key.toLowerCase();
    if (!DROP_RESPONSE.has(lower)) out[lower] = value;
  });
  return out;
}

/**
 * Providers whose API has no `developer` role (Anthropic, Bedrock) read it as `system`.
 * OpenAI-family providers keep it untouched: they accept it natively.
 */
export function developerAsSystem<T extends { role: string }>(messages: T[]): T[] {
  return messages.map((m) => (m.role === 'developer' ? { ...m, role: 'system' } : m));
}

/**
 * Error carrying the SDK-style `status`/`headers`/`error` shape so the resilience
 * classifier sees the real HTTP status and retry-after instead of a generic fault.
 */
export async function upstreamError(response: Response, provider: string): Promise<Error> {
  const text = await response.text().catch(() => '');
  let body: unknown;
  try { body = JSON.parse(text); } catch { /* non-JSON body */ }
  return Object.assign(new Error(`${provider} returned ${response.status}: ${text}`), {
    status: response.status,
    headers: Object.fromEntries(response.headers),
    ...(body !== undefined ? { error: body } : {}),
  });
}
