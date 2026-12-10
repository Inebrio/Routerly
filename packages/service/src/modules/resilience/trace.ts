import type { TraceEntry } from '@routerly/shared';
import type { RoutingBlock } from './routing.js';

/**
 * The one trace entry of a routing call Routerly did not make because the model is cooling down or locked out
 * (ROUT-1086). Same shape for every routing feature, so the dashboard draws it once (`resilience:blocked`, next to
 * `privacy:blocked`). The request is served by the reserves; the entry says which model was skipped and until when.
 */
export function emitResilienceBlocked(
  emit: ((entry: TraceEntry) => void) | undefined,
  modelId: string,
  callType: 'routing',
  block: RoutingBlock,
): void {
  emit?.({
    panel: 'router-response',
    message: 'resilience:blocked',
    details: { modelId, callType, level: block.level, until: block.until, ...(block.limit ? { limit: block.limit } : {}) },
  });
}
