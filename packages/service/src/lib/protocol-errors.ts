/**
 * Provider-shaped error bodies for the /v1/* proxy surface, so official OpenAI / Anthropic
 * SDKs parse Routerly's own errors (auth, bad JSON, no candidate) like a provider error.
 */
export type ErrorProtocol = 'openai' | 'anthropic';

export function protocolForUrl(url: string): ErrorProtocol {
  return url.split('?')[0]!.startsWith('/v1/messages') ? 'anthropic' : 'openai';
}

/** The 429 of a spending or usage limit, as the SDK of each protocol reads it: the limit of a model or of a guardrail judge. */
export function budgetLimitBlock(protocol: ErrorProtocol, message: string): { kind: 'block'; status: 429; body: Record<string, unknown> } {
  const body = protocol === 'anthropic'
    ? { type: 'error', error: { type: 'rate_limit_error', message } }
    : { error: { message, type: 'insufficient_quota' } };
  return { kind: 'block', status: 429, body };
}

/** Upstream statuses that are deterministic for the request/credential: returned to the client when no candidate succeeds, with 429 so SDK clients can back off (5xx stays a generic 503). Fallback between candidates is unchanged. */
export const UPSTREAM_PASSTHROUGH_STATUS = [400, 401, 403, 404, 413, 422, 429];

/** Retry-After headers of an upstream 429, so SDK clients apply the provider's own backoff. Accepts a plain record (SDK error) or a fetch Headers. */
export function retryAfterHeaders(headers: unknown): Record<string, string> | undefined {
  if (!headers || typeof headers !== 'object') return undefined;
  const get = (n: string): string | undefined => {
    const h = headers as { get?: (k: string) => string | null } & Record<string, unknown>;
    if (typeof h.get === 'function') return h.get(n) ?? undefined;
    const k = Object.keys(h).find((x) => x.toLowerCase() === n);
    return k && typeof h[k] === 'string' ? (h[k] as string) : undefined;
  };
  const out: Record<string, string> = {};
  for (const n of ['retry-after', 'retry-after-ms']) { const v = get(n); if (v !== undefined) out[n] = v; }
  return Object.keys(out).length ? out : undefined;
}

const ANTHROPIC_TYPES: Record<number, string> = {
  400: 'invalid_request_error',
  401: 'authentication_error',
  403: 'permission_error',
  404: 'not_found_error',
  413: 'request_too_large',
  422: 'invalid_request_error',
  429: 'rate_limit_error',
  503: 'overloaded_error',
};

const OPENAI_TYPES: Record<number, string> = {
  400: 'invalid_request_error',
  401: 'invalid_request_error',
  403: 'permission_error',
  404: 'invalid_request_error',
  413: 'invalid_request_error',
  422: 'invalid_request_error',
  429: 'rate_limit_error',
};

export function protocolError(
  protocol: ErrorProtocol,
  status: number,
  message: string,
  code?: string,
): Record<string, unknown> {
  if (protocol === 'anthropic') {
    return { type: 'error', error: { type: ANTHROPIC_TYPES[status] ?? 'api_error', message } };
  }
  return { error: { message, type: OPENAI_TYPES[status] ?? 'server_error', param: null, code: code ?? null } };
}

/**
 * Body for an upstream provider error returned to the client as-is: kept untouched when it is
 * already in the client protocol's shape, otherwise rebuilt from its message (a provider of the
 * other protocol sits behind the lane, e.g. an Anthropic 401 reached through /v1/chat/completions).
 */
export function upstreamErrorBody(protocol: ErrorProtocol, status: number, body: unknown): unknown {
  const b = body && typeof body === 'object' ? (body as Record<string, unknown>) : undefined;
  const inner = b?.['error'] && typeof b['error'] === 'object' ? (b['error'] as Record<string, unknown>) : undefined;
  // The OpenAI SDK exposes the inner `error` object only: restore the wire envelope.
  if (protocol === 'openai' && inner === undefined && typeof b?.['message'] === 'string') return { error: b };
  const isAnthropicShape = b?.['type'] === 'error' && inner !== undefined;
  if (inner !== undefined && (protocol === 'anthropic') === isAnthropicShape) return b;
  // OAuth2 token endpoints (Google for Vertex, RFC 6749 5.2) answer a flat {error: code, error_description}.
  const oauthCode = typeof b?.['error'] === 'string' ? b['error'] : undefined;
  const oauthText = typeof b?.['error_description'] === 'string' ? b['error_description'] : oauthCode;
  const msg = typeof inner?.['message'] === 'string' ? inner['message'] : typeof b?.['message'] === 'string' ? b['message'] : typeof b?.['detail'] === 'string' ? b['detail'] : oauthText ?? (typeof body === 'string' ? body : `Upstream provider returned HTTP ${status} with no error body`);
  return protocolError(protocol, status, msg, oauthCode);
}

/**
 * Upstream error of one model for the client. A 401 on an OAuth connection says the token is
 * invalid or expired and names the connection (ROUT-935); everything else is the provider's own text.
 */
/** Text of a refused OAuth token, naming its connection (ROUT-935). Shared by the request lanes and the model test. */
export function oauthRejectedMessage(connectionLabel: string, provider?: string): string {
  // A github-copilot connection is authorized, never typed: there is no token to save.
  const fix = provider === 'github-copilot' ? 'Reconnect the account.' : 'Reconnect the account or save a new token.';
  return `The OAuth token of connection "${connectionLabel}" is invalid or expired. ${fix}`;
}

export function upstreamErrorBodyFor(protocol: ErrorProtocol, model: { provider?: string; connectionLabel?: string } | undefined, status: number, body: unknown): unknown {
  if (status === 401 && model?.connectionLabel) return protocolError(protocol, 401, oauthRejectedMessage(model.connectionLabel, model.provider));
  return upstreamErrorBody(protocol, status, body);
}

/** "<status> <provider text>" of an upstream error, appended to the generic 503 so the client sees why every candidate failed (5xx is not passed through, ROUT-662). */
export function upstreamErrorText(status: number, body: unknown): string {
  const e = (upstreamErrorBody('openai', status, body) as { error?: { message?: unknown } }).error;
  return `${status} ${typeof e?.message === 'string' ? e.message : ''}`.trim().slice(0, 300).replace(/[.\s]+$/, ''); // callers append their own "."
}
