/**
 * The one place where a fallback that answered a request is reported (ROUT-1063): the
 * `routing.fallback_used` notification event (with `quotaFallback`) and the fallback counter.
 * Both plain-Router lanes (OpenAI and Anthropic) call it; neither emits or counts on its own.
 */
import { isQuotaModel } from '@routerly/shared';
import type { ProxyContext } from './context.js';
import { readConfig } from '../config/loader.js';
import { emitEvent } from '../notifications/emitter.js';
import { recordFallback } from '../observability/fallback-counter.js';

/**
 * Whether a model draws on a quota: `isQuotaModel` (ROUT-1059) on its connection, the same definition
 * the router applies for `quotaLastResort`. Read only when a candidate failed. Never throws: it only
 * describes a request that is being served, so an unreadable file is logged and reads as not a quota.
 */
export async function drawsOnQuota(ctx: ProxyContext, model: { connectionId?: string }): Promise<boolean> {
  try {
    const connections = await readConfig('connections');
    return isQuotaModel(connections.find((c) => c.id === model.connectionId));
  } catch (err) {
    ctx.log.warn({ err }, 'routing: connections unreadable, fallback reported as not on a quota');
    return false;
  }
}

/**
 * Called once, when a candidate other than the primary produced the answer. Not called when the
 * primary answers (or when nothing answers): the caller checks that before.
 */
export async function reportFallbackUsed(
  ctx: ProxyContext,
  primaryModelId: string,
  fallback: { id: string; connectionId?: string },
): Promise<void> {
  const routerId = ctx.router.id;
  const quotaFallback = await drawsOnQuota(ctx, fallback);
  recordFallback({ routerId, fallbackModelId: fallback.id, quota: quotaFallback });
  void emitEvent(
    'routing.fallback_used',
    'info',
    { routerId, primaryModelId, fallbackModelId: fallback.id, traceId: ctx.traceId, quotaFallback },
    { routerId, log: ctx.log },
  );
}
