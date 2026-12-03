/**
 * The one place where a fallback that answered a request is reported (ROUT-1063): the
 * `routing.fallback_used` notification event (with `quotaFallback`) and the fallback counter.
 * Both plain-Router lanes (OpenAI and Anthropic) call it; neither emits or counts on its own.
 */
import { isQuotaProvider } from '@routerly/shared';
import type { ProxyContext } from './context.js';
import { emitEvent } from '../notifications/emitter.js';
import { recordFallback } from '../observability/fallback-counter.js';

/**
 * Called once, when a candidate other than the primary produced the answer. Not called when the
 * primary answers (or when nothing answers): the caller checks that before.
 */
export function reportFallbackUsed(
  ctx: ProxyContext,
  primaryModelId: string,
  fallback: { id: string; provider: string },
): void {
  const routerId = ctx.router.id;
  const quotaFallback = isQuotaProvider(fallback.provider);
  recordFallback({ routerId, fallbackModelId: fallback.id, quota: quotaFallback });
  void emitEvent(
    'routing.fallback_used',
    'info',
    { routerId, primaryModelId, fallbackModelId: fallback.id, traceId: ctx.traceId, quotaFallback },
    { routerId, log: ctx.log },
  );
}
