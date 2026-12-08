/**
 * Exhaustion of a request's candidates (ROUT-1002): the one place that decides the answer
 * to the client when no candidate produced a result. Every lane (OpenAI, Anthropic, Responses)
 * and the Orchestrator record their failures here and ask this module for the final status,
 * instead of keeping a private "last error" each.
 *
 * Decision, in order:
 * 1. A transient failure in this request (HTTP 408, 429, 5xx, or no HTTP status with a fault
 *    other than `auth`: timeout, network, rate limit by message) OR a candidate removed by the
 *    resilience pre-filter for a cooldown: the client gets a retriable status (429 when a rate
 *    limit or a cooldown is involved, else 503) with `Retry-After`. A deterministic 4xx from
 *    a later candidate does not hide the retriable failure of an earlier one.
 * 2. Otherwise a deterministic upstream 4xx (400, 401, 403, 404, 413, 422) of the last
 *    candidate that failed with one, in the upstream's own body, shaped for the client protocol.
 * 3. Otherwise, when the routing refused every model and nothing comes back with time (ROUT-1001), a 503
 *    with `x-should-retry: false`; else a generic 503 that names the last failure.
 * Routing refusals feed the same decision: their cooldowns and the end of a time-bound policy exclusion
 * (`recordRecoveries`) count as cooldowns in 1.
 */
import { classifyUpstreamError } from '../resilience/classifier.js';
import type { ModelConfig } from '@routerly/shared';
import { isDeclaredPause, type ResilienceExclusion } from '../resilience/filter.js';
import { getResilienceStore } from '../resilience/index.js';
import { pausedConnectionsText, providerPauseAnswer, retryAfterSeconds, type PausedCandidate } from '../resilience/provider-pause.js';
import { timedBlock } from '../resilience/routing.js';
import { COOLDOWN_MS } from '../routing/fallback/index.js';
import {
  protocolError,
  retryAfterHeaders,
  upstreamErrorBodyFor,
  upstreamErrorText,
  UPSTREAM_PASSTHROUGH_STATUS,
  type ErrorProtocol,
} from '../../lib/protocol-errors.js';
import { describeAttemptFailure } from './candidate-loop.js';
import { rememberUpstreamError } from './last-upstream-error.js';
import type { ProxyContext } from './context.js';

/** The block a lane writes when every candidate is exhausted. */
export interface ExhaustedBlock {
  kind: 'block';
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

interface RecordedFailure {
  /** HTTP status of the upstream answer; absent for a network or local fault. */
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
  /** Client-safe reason: `<status> <provider text>` or an error code or name, never a message with request details. */
  text: string;
  /** Worth retrying later (408, 429, 5xx, or no status and a fault other than `auth`). */
  transient: boolean;
  model?: { provider?: string; connectionLabel?: string };
}

/** Failures of one client request, across every candidate it tried (orchestrator candidates included). */
export class ExhaustionLog {
  private readonly failures: RecordedFailure[] = [];
  /** `until` of each candidate removed for a cooldown (absent when the cooldown has no end time). */
  private readonly cooldowns: Array<number | undefined> = [];
  private readonly pauses: PausedCandidate[] = [];
  /** The routing refused with nothing that ends with time (ROUT-1001): retrying the same request cannot help. */
  private unroutable = false;

  recordFailure(failure: RecordedFailure): void {
    this.failures.push(failure);
  }

  /** Candidates the resilience pre-filter removed for a cooldown. A lockout is not retriable and is ignored here. */
  recordCooldowns(excluded: ResilienceExclusion[]): void {
    for (const e of excluded) if (e.reason === 'cooldown') this.cooldowns.push(e.until);
  }

  /** End times of policy exclusions that lift on their own (rate-limit window, ROUT-1001): retriable like a cooldown. */
  recordRecoveries(untils: number[]): void {
    this.cooldowns.push(...untils);
  }

  /** Every model of a router was refused by the routing and none comes back with time (ROUT-1001). */
  markUnroutable(): void {
    this.unroutable = true;
  }

  /** Candidates paused by a limit their provider declared (ROUT-1089): an orchestrator child router that refused for it. */
  recordPauses(paused: PausedCandidate[]): void {
    this.pauses.push(...paused);
  }

  /** True when a declared provider pause took part in this request's exhaustion. */
  hasPauses(): boolean {
    return this.pauses.length > 0;
  }

  /**
   * The answer when no candidate produced a result. `generic` is the lane's own wording of
   * "every candidate failed", shown with the last failure.
   */
  decide(protocol: ErrorProtocol, generic: string): ExhaustedBlock {
    const last = this.failures.at(-1);
    const transient = this.failures.filter((f) => f.transient);
    const paused = this.pauses.length > 0;
    // Only declared provider pauses and no real failure that could clear sooner: the provider-limit 429 (ROUT-1089).
    if (paused && transient.length === 0) return providerPauseAnswer(protocol, this.pauses);
    const cooled = this.cooldowns.length > 0 || paused;

    if (transient.length > 0 || cooled) {
      const lastTransient = transient.at(-1);
      const shown = lastTransient ?? last;
      const rateLimit = transient.filter((f) => f.status === 429).at(-1);
      const status = cooled || rateLimit ? 429 : 503;
      let headers = [...transient].reverse().find((f) => f.headers)?.headers ?? { 'retry-after': String(this.cooldownSeconds()) };
      if (paused) {
        // The client waits the shorter of the real failure's wait and the first declared reset: hours of a weekly
        // window must not hide a fault that clears in seconds, nor the other way round.
        const pauseWait = retryAfterSeconds(this.pauses);
        const own = Number(headers['retry-after']);
        if (!Number.isFinite(own) || pauseWait < own) headers = { ...headers, 'retry-after': String(pauseWait) };
      }
      const pausedText = paused ? ` Provider usage limit reached on ${pausedConnectionsText(this.pauses)}.` : '';
      // A provider's own 429 keeps its body, so the SDK shows the provider's text; everything else gets the lane's wording.
      const body = rateLimit && status === 429
        ? upstreamErrorBodyFor(protocol, rateLimit.model, 429, rateLimit.body)
        : errorBody(protocol, status, `${generic}${shown ? ` Last failure: ${shown.text}.` : ''}${pausedText}`);
      return { kind: 'block', status, body, headers };
    }

    const client = [...this.failures].reverse().find((f) => f.status !== undefined && UPSTREAM_PASSTHROUGH_STATUS.includes(f.status));
    if (client?.status !== undefined) {
      return { kind: 'block', status: client.status, body: upstreamErrorBodyFor(protocol, client.model, client.status, client.body) };
    }
    if (this.unroutable && this.failures.length === 0) {
      // Not an overload: `x-should-retry: false` stops the Anthropic/OpenAI SDKs and Claude Code from retrying a 503.
      const body = protocol === 'anthropic'
        ? { type: 'error', error: { type: 'api_error', message: generic } }
        : { error: { message: generic, type: 'server_error' } };
      return { kind: 'block', status: 503, body, headers: { 'x-should-retry': 'false' } };
    }
    return { kind: 'block', status: 503, body: errorBody(protocol, 503, `${generic}${last ? ` Last failure: ${last.text}.` : ''}`) };
  }

  /** Seconds until the earliest cooldown ends, at least 1; the router's own cooldown when none has an end time. */
  private cooldownSeconds(): number {
    const untils = this.cooldowns.filter((u): u is number => u !== undefined);
    if (untils.length === 0) return Math.ceil(COOLDOWN_MS / 1000);
    return Math.max(1, Math.ceil((Math.min(...untils) - Date.now()) / 1000));
  }
}

/** Body of a status Routerly decides (not an upstream one): the protocol's own shape, as the lanes wrote it before. */
function errorBody(protocol: ErrorProtocol, status: number, message: string): unknown {
  if (protocol === 'anthropic') return protocolError(protocol, status, message);
  return { error: { message, type: status === 429 ? 'rate_limit_error' : 'server_error' } };
}

/** The request's exhaustion log, created on first use. Orchestrator candidate views share it with their parent context. */
export function exhaustionOf(ctx: ProxyContext): ExhaustionLog {
  ctx.exhaustion ??= new ExhaustionLog();
  return ctx.exhaustion;
}

/**
 * `retry-after` of a provider 429 that carried none, from the pause the same answer has just set (ROUT-1089): only
 * when the provider declared its end (quota window or Retry-After), never for a progressive wait.
 */
function declaredRetryAfter(model: ModelConfig | undefined): Record<string, string> | undefined {
  const block = model ? timedBlock(getResilienceStore(), model) : undefined;
  if (!block || !isDeclaredPause(block)) return undefined;
  return { 'retry-after': String(retryAfterSeconds([block])) };
}

/**
 * Records what the last attempt stashed on the context (`attemptError` / `attemptResponse`). Call it
 * before `takeAttemptFailure`, which clears the stash. A local skip (budget, compactor) records nothing.
 */
export function recordAttemptFailure(ctx: ProxyContext, model?: ModelConfig & { connectionLabel?: string }): void {
  const ar = ctx.attemptResponse;
  const status = ar?.status;
  if (ctx.attemptError === undefined && status === undefined) return;
  const transient = status !== undefined
    ? status === 408 || status === 429 || status >= 500
    : classifyUpstreamError(ctx.attemptError, ar).category !== 'auth';
  const headers = transient ? (retryAfterHeaders(ar?.headers) ?? (status === 429 ? declaredRetryAfter(model) : undefined)) : undefined;
  const text = status !== undefined ? upstreamErrorText(status, ar?.body) : (describeAttemptFailure(ctx) ?? 'error');
  exhaustionOf(ctx).recordFailure({
    ...(status !== undefined ? { status, body: ar?.body } : {}),
    ...(headers ? { headers } : {}),
    text,
    transient,
    ...(model ? { model } : {}),
  });
  if (status !== undefined && UPSTREAM_PASSTHROUGH_STATUS.includes(status)) {
    rememberUpstreamError(ctx.router.id, status, ar?.body, status === 429 ? headers : undefined);
  }
}
