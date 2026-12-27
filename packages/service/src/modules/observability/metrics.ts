import type { FastifyPluginAsync } from 'fastify';
import { readConfig } from '../config/loader.js';
import { listEffectiveModelsIncludingDisabled } from '../provider/list-effective.js';
import type { Integration, PrometheusIntegration, Settings } from '@routerly/shared';
import { getFallbackCounts } from './fallback-counter.js';
import {
  aggregate,
  percentile,
  routerBudgetRatio,
  renderMetric,
  type Metric,
  type Sample,
} from './metrics-snapshot.js';

/** The Prometheus integration in force: the one `/metrics` serves. Any further one has no effect. */
export const firstPrometheus = (list: Integration[]) => list.find((i): i is PrometheusIntegration => i.type === 'prometheus');

/** How `/metrics` answers: whether it is on and the bearer it asks for, if any. */
function metricsAccess(settings: Settings): { enabled: boolean; bearer?: string } {
  const prom = firstPrometheus(settings.integrations ?? []);
  // Without an integration the legacy flat fields apply.
  const enabled = prom ? !!prom.enabled : settings.metricsEnabled !== false;
  const bearer = prom ? prom.authToken : settings.prometheusAuthToken;
  return { enabled, ...(bearer ? { bearer } : {}) };
}

/** Whether a settings change gives new access to `/metrics`: a bearer not stored before, or no bearer at all. */
export function opensMetrics(before: Settings, after: Settings): boolean {
  const was = metricsAccess(before);
  const now = metricsAccess(after);
  if (now.bearer) return ![was.bearer, before.prometheusAuthToken].includes(now.bearer);
  return now.enabled && !(was.enabled && !was.bearer);
}

export const metricsRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/metrics', async (request, reply) => {
    const { enabled, bearer } = metricsAccess(await readConfig('settings'));
    if (!enabled) return reply.status(404).send('metrics disabled');
    if (bearer && request.headers['authorization'] !== `Bearer ${bearer}`) {
      return reply.status(401).send('unauthorized');
    }

    // observability: must still account for disabled-connection models
    const [usage, routers, models] = await Promise.all([
      readConfig('usage'),
      readConfig('routers'),
      listEffectiveModelsIncludingDisabled(),
    ]);

    const routerName = (id: string): string => routers.find((p) => p.id === id)?.name ?? id;
    const modelInfo = (id: string): { model: string; provider: string } => {
      const m = models.find((mm) => mm.id === id);
      return { model: id, provider: m?.provider ?? 'unknown' };
    };

    const agg = aggregate(usage, routerName, modelInfo, getFallbackCounts());

    const requestsMetric: Metric = {
      name: 'routerly_requests_total',
      help: 'Total requests',
      type: 'counter',
      samples: [...agg.requests.values()].map((e) => ({ labels: e.labels, value: e.value })),
    };

    const tokensMetric: Metric = {
      name: 'routerly_tokens_total',
      help: 'Total tokens by type',
      type: 'counter',
      samples: [...agg.tokens.values()].map((e) => ({ labels: e.labels, value: e.value })),
    };

    const costMetric: Metric = {
      name: 'routerly_cost_usd_total',
      help: 'Total cost in USD',
      type: 'counter',
      samples: [...agg.cost.values()].map((e) => ({ labels: e.labels, value: +e.value.toFixed(6) })),
    };

    const p50Samples: Sample[] = [];
    const p95Samples: Sample[] = [];
    for (const d of agg.durations.values()) {
      const sorted = [...d.latencies].sort((a, b) => a - b);
      p50Samples.push({ labels: d.labels, value: percentile(sorted, 50) });
      p95Samples.push({ labels: d.labels, value: percentile(sorted, 95) });
    }

    const p50Metric: Metric = {
      name: 'routerly_request_duration_p50_ms',
      help: 'Request duration p50 in ms (last 100 records)',
      type: 'gauge',
      samples: p50Samples,
    };
    const p95Metric: Metric = {
      name: 'routerly_request_duration_p95_ms',
      help: 'Request duration p95 in ms (last 100 records)',
      type: 'gauge',
      samples: p95Samples,
    };

    const budgetSamples: Sample[] = [];
    for (const router of routers) {
      const ratio = await routerBudgetRatio(router, models);
      budgetSamples.push({ labels: { router: router.name }, value: +ratio.toFixed(6) });
    }
    const budgetMetric: Metric = {
      name: 'routerly_budget_used_ratio',
      help: 'Budget used ratio per router (0-1)',
      type: 'gauge',
      samples: budgetSamples,
    };

    const fallbacksMetric: Metric = {
      name: 'routerly_fallbacks_total',
      help: 'Requests answered by a fallback model after the primary failed, since the service started; quota=true when the fallback is a subscription quota model',
      type: 'counter',
      samples: [...agg.fallbacks.values()].map((e) => ({ labels: e.labels, value: e.value })),
    };

    const body = [requestsMetric, tokensMetric, costMetric, fallbacksMetric, p50Metric, p95Metric, budgetMetric]
      .map(renderMetric)
      .join('\n\n')
      .concat('\n');

    return reply.type('text/plain; version=0.0.4; charset=utf-8').send(body);
  });
};
