import type { ResiliencePauseOrigin } from '@routerly/shared';
import { protocolError, type ErrorProtocol } from '../../lib/protocol-errors.js';

/** A candidate left out because its provider declared the end of its pause (ROUT-1089). */
export interface PausedCandidate {
  modelId: string;
  /** Connection label (its id when the label is unknown). */
  connection: string;
  until: number;
  window?: string;
  origin: ResiliencePauseOrigin;
}

/**
 * Thrown by the router when every candidate is paused by a limit the provider declared: no candidate is called,
 * the client gets a 429 with the first reset (ROUT-1089). The message starts with the usage error code.
 */
export class ProviderLimitPausedError extends Error {
  constructor(readonly paused: PausedCandidate[]) {
    super(`provider_limit_paused: ${providerPauseMessage(paused)}`);
    this.name = 'ProviderLimitPausedError';
  }
}

/** Seconds until the first declared reset, at least 1 (the value of the `retry-after` header). */
export function retryAfterSeconds(paused: Pick<PausedCandidate, 'until'>[], now = Date.now()): number {
  return Math.max(1, Math.ceil((Math.min(...paused.map(p => p.until)) - now) / 1000));
}

/** ISO 8601 UTC without milliseconds. */
const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

/** `connection "A" (window w, resets at ISO)` (or `connections …, …`): each paused connection once, its earliest reset. */
export function pausedConnectionsText(paused: PausedCandidate[]): string {
  const byConnection = new Map<string, PausedCandidate>();
  for (const p of paused) {
    const seen = byConnection.get(p.connection);
    if (!seen || p.until < seen.until) byConnection.set(p.connection, p);
  }
  const parts = [...byConnection.values()].map(p => `"${p.connection}" (${p.window ? `window ${p.window}, ` : ''}resets at ${iso(p.until)})`);
  return `connection${parts.length > 1 ? 's' : ''} ${parts.join(', ')}`;
}

/** Client text: the paused connections with their window and reset, then when to retry. */
export function providerPauseMessage(paused: PausedCandidate[]): string {
  return `Provider usage limit reached on ${pausedConnectionsText(paused)}: `
    + `no model of this router can serve the request until then. Retry after ${iso(Math.min(...paused.map(p => p.until)))}.`;
}

/** The 429 of every candidate paused by a declared provider limit: shared by the router refusal and the orchestrator's exhaustion. */
export function providerPauseAnswer(protocol: ErrorProtocol, paused: PausedCandidate[], now = Date.now()): ReturnType<typeof unavailableAnswer> {
  return unavailableAnswer(protocol, 429, 'provider_limit_paused', providerPauseMessage(paused), retryAfterSeconds(paused, now));
}

/**
 * The answer Routerly gives itself when no candidate can be called: the client protocol's error shape, the usage
 * error code (OpenAI `code`) and, when the wait is known, `retry-after` in seconds. Shared by the provider-limit
 * 429 (ROUT-1089) and the other no-candidate causes.
 */
export function unavailableAnswer(
  protocol: ErrorProtocol,
  status: number,
  code: string,
  message: string,
  retryAfter?: number,
): { kind: 'block'; status: number; body: Record<string, unknown>; headers?: Record<string, string> } {
  return {
    kind: 'block',
    status,
    body: protocolError(protocol, status, message, code),
    ...(retryAfter !== undefined ? { headers: { 'retry-after': String(retryAfter) } } : {}),
  };
}
