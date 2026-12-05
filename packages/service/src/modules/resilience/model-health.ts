import type { EffectiveModel, ModelHealth, ToolRequestHealth, UsageRecord } from '@routerly/shared';
import { resilienceKeys } from './keys.js';
import { getResilienceStore } from './index.js';

/** Five-minute window of the error-rate columns (GET /api/health/providers, MCP get_model_health). */
const RATE_WINDOW_MS = 300_000;
const HOUR_MS = 3_600_000;

type Status = ModelHealth['status'];
type BreakerEntries = ReturnType<typeof liveBreakers>;

/** Live breaker snapshot (one for all models). */
function liveBreakers() {
  return getResilienceStore()?.snapshot().entries ?? [];
}

/** Same thresholds for the model and for its tool class (ROUT-1128). No calls in the window = nodata (ROUT-838). */
function statusOf(total: number, errorRate: number): Status {
  if (total === 0) return 'nodata';
  if (errorRate < 0.05) return 'healthy';
  if (errorRate < 0.5) return 'degraded';
  return 'unavailable';
}

/** 95th percentile of a numeric array (0 when empty). Nearest-rank method. */
function p95(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!;
}

/**
 * Operational status of each model from its recent usage records (ROUT-1128: extracted from the
 * HTTP route so the API and the MCP tool `get_model_health` return the same numbers).
 *
 * `records` is the usage visible to the caller (already scoped); `breakers` is the live resilience snapshot.
 * `toolRequests` is the class of requests with tools over the same five minutes, `null` when there is none:
 * no data is not a 0% error rate.
 */
export function computeModelHealth(
  models: EffectiveModel[],
  records: UsageRecord[],
  now: number = Date.now(),
  breakers: BreakerEntries = liveBreakers(),
): ModelHealth[] {
  const fiveMinAgo = now - RATE_WINDOW_MS;
  const oneHourAgo = now - HOUR_MS;
  const breakerByKey = new Map(breakers.map(e => [`${e.key.level}:${e.key.id}`, e] as const));

  return models.map(model => {
    const mine = records.filter(r => r.modelId === model.id);
    // Guardrail blocks aren't model errors — exclude them from health entirely (#77).
    const recent = mine.filter(r => new Date(r.timestamp).getTime() >= fiveMinAgo && r.outcome !== 'blocked');
    const total = recent.length;
    // A moderation refusal is not a model fault (ROUT-630), same rule as the health policy.
    const errors = recent.filter(r => r.outcome !== 'success' && !r.moderationRefusal).length;
    const errorRate = total > 0 ? errors / total : 0;

    // Requests with tools in the same window: a 400 on them is counted here (requestRejected) and in the model rate.
    const toolRecent = recent.filter(r => r.withTools === true);
    const toolErrors = toolRecent.filter(r => r.outcome !== 'success' && !r.moderationRefusal).length;
    const toolRequests: ToolRequestHealth | null = toolRecent.length > 0
      ? { total: toolRecent.length, errors: toolErrors, errorRate: toolErrors / toolRecent.length, status: statusOf(toolRecent.length, toolErrors / toolRecent.length) }
      : null;

    const requestsLastHour = mine.filter(r => new Date(r.timestamp).getTime() >= oneHourAgo).length;

    // p95 latency over the last hour (null when no sample — health distinguishes "no data" from 0ms)
    const lastHourNonBlocked = mine.filter(r => new Date(r.timestamp).getTime() >= oneHourAgo && r.outcome !== 'blocked');
    const latencies = lastHourNonBlocked.map(r => r.latencyMs).filter((n): n is number => typeof n === 'number');
    const p95LatencyMs = latencies.length > 0 ? p95(latencies) : null;

    const lastSuccess = [...mine].reverse().find(r => r.outcome === 'success');
    const lastSuccessAt = lastSuccess ? lastSuccess.timestamp : null;

    const keys = resilienceKeys(model);
    // The breaker lives on the connection (ROUT-985): the column shows the connection that serves this model.
    const connection = breakerByKey.get(`${keys.connection.level}:${keys.connection.id}`);
    const circuitState = connection?.state ?? 'closed';
    const cooldownUntil = connection?.cooldownUntil ?? null;
    const lockoutUntil = breakerByKey.get(`${keys.model.level}:${keys.model.id}`)?.lockoutUntil ?? null;

    return {
      modelId: model.id,
      name: model.name,
      provider: model.provider,
      status: statusOf(total, errorRate),
      errorRate,
      p95LatencyMs,
      requestsLastHour,
      lastSuccessAt,
      circuitState,
      cooldownUntil,
      lockoutUntil,
      toolRequests,
    };
  });
}
