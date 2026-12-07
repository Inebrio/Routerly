import { defineModule, type Processor, type RouterlyModule } from '../../core/index.js'
import { USAGE_TRACKER, PROXY_PIPELINE } from '../../core/tokens.js'
import type { ProxyContext } from '../reverse-proxy/context.js'
import { listEffectiveModelsIncludingDisabled } from '../provider/list-effective.js'
import { TRACE_COMPLETED_TOPIC, type TraceCompletedEvent } from '../trace/publish.js'
import { readConfig } from '../config/loader.js'
import { applyUsageRetention, stripStoredTraceContent } from '../config/usageNdjson.js'
import { applyActivityRetention } from './activity.js'
import { flushTrace } from './pending.js'
import { runQuotaAlerts } from './quota-consumption-alert.js'
import { trackUsage } from './tracker.js'

// Same shape as observability/index.ts's runner: a module-level unref'd
// setInterval, cleared on stop(). Same 60s cadence as
// observability/runner.ts's integration push — one existing precedent in
// this codebase for "periodic background sweep interval", reused rather than
// invented (RTR-06/AC3).
let sweepTimer: NodeJS.Timeout | null = null
let quotaAlertTimer: NodeJS.Timeout | null = null
let warnedUnbounded = false

async function runRetentionSweep(): Promise<void> {
  try {
    const { usageRetention, traceContentRetentionHours } = await readConfig('settings')
    // Captured text has its own, shorter life than the usage history (default 24h).
    const keepMs = (traceContentRetentionHours ?? DEFAULT_TRACE_CONTENT_RETENTION_HOURS) * 3_600_000
    try {
      await stripStoredTraceContent((r) => Date.now() - new Date(r.timestamp).getTime() >= keepMs)
    } catch (err) {
      console.error('[usage] removing old captured text from usage.ndjson failed:', err)
    }
    if (!usageRetention) {
      if (!warnedUnbounded) {
        warnedUnbounded = true;
        console.warn('[usage] usageRetention is not set: usage.ndjson has no size or age limit and grows without bound. Set usageRetention in settings.json (a fresh install writes a default).');
      }
      return
    }
    // Independent files: one failing sweep must not skip the other, and neither fails silently.
    const [usage, activity] = await Promise.allSettled([applyUsageRetention(usageRetention), applyActivityRetention(usageRetention)])
    if (usage.status === 'rejected') console.error('[usage] usage.ndjson retention sweep failed:', usage.reason)
    if (activity.status === 'rejected') console.error('[usage] activity.ndjson retention sweep failed:', activity.reason)
  } catch (err) {
    // A sweep failure must never crash the server, but it is always logged.
    console.error('[usage] retention sweep failed:', err)
  }
}

/** Hours captured prompt/response text lives in a stored trace when settings say nothing. */
export const DEFAULT_TRACE_CONTENT_RETENTION_HOURS = 24

export const usageModule: RouterlyModule = defineModule({
  manifest: { id: 'usage', version: '0.6.1', dependsOn: { 'reverse-proxy': '^0.6.1', config: '^0.6.1' } },
  register({ container, events }) {
    container.register(USAGE_TRACKER, { trackUsage })

    // The trace is complete here, so the records held for it can be written with
    // the whole thing — recap included.
    events.subscribe(TRACE_COMPLETED_TOPIC, (_topic, payload) => {
      void flushTrace((payload as TraceCompletedEvent).traceId)
    })

    const finalize: Processor<ProxyContext> = {
      id: 'usage.finalize',
      phase: 'finalize',
      async run(ctx) {
        // Only the guardrail-blocked usage event lives here (today: trackBlockedRequest in routes/*.ts).
        // Completion / stream / messages / passthrough usage is self-tracked upstream, do not re-record.
        const blockedBy = ctx.blockedBy
        if (!blockedBy) {
          // Router without an available model: 503 (or the last upstream error), nothing was sent upstream (ROUT-794).
          if (!ctx.noModelsError) return
          const models = await listEffectiveModelsIncludingDisabled()
          const firstModelId = ctx.router.models?.[0]?.modelId
          const model = firstModelId ? models.find((m) => m.id === firstModelId) : undefined
          await trackUsage({
            routerId: ctx.router.id,
            ...(model ? { model } : { modelId: 'unknown' }),
            inputTokens: 0,
            outputTokens: 0,
            latencyMs: 0,
            outcome: 'error',
            errorMessage: ctx.noModelsError,
            errorStatus: ctx.noModelsStatus ?? 503,
            callType: 'completion',
            traceId: ctx.traceId,
            ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
            token: ctx.token,
          }).catch(() => {})
          return
        }
        const isBudget = blockedBy === 'budget' // limit rejection, not a guardrail rule
        // ROUT-943: a block by an orchestrator candidate is recorded on that candidate, under its orchestrator.
        const blocker = ctx.blockedRouter ?? ctx.router
        // usage attribution: still account for disabled-connection models
        const models = await listEffectiveModelsIncludingDisabled()
        const firstModelId = blocker.models?.[0]?.modelId
        const model = firstModelId ? models.find((m) => m.id === firstModelId) : undefined
        if (!model) return // ponytail: no router model to attribute to -> nothing to record
        await trackUsage({
          routerId: blocker.id,
          ...(ctx.blockedRouter && ctx.orchestratorId ? { orchestratorId: ctx.orchestratorId } : {}),
          model,
          inputTokens: 0,
          outputTokens: 0,
          latencyMs: 0,
          outcome: 'blocked',
          callType: isBudget ? 'completion' : 'guardrail',
          traceId: ctx.traceId,
          ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
          ...(isBudget ? {} : { guardrailTriggered: blockedBy }),
          blockedBy,
          ...(isBudget ? { errorStatus: 429 } : {}),
          token: ctx.token,
        }).catch(() => {})
      },
    }

    container.resolve(PROXY_PIPELINE).contribute(finalize)
  },

  // The retention sweep runs for as long as this module does: one immediate
  // run on start (so a freshly-configured policy takes effect without
  // waiting a full interval), then on the interval until stop().
  async start() {
    // Not awaited: an oversized file can take minutes to trim and must not hold up startup.
    void runRetentionSweep()
    // ponytail: unref'd — the listening socket is what keeps the process alive.
    sweepTimer ??= setInterval(() => { void runRetentionSweep() }, 60_000).unref()
    // Hourly token alert on quota models (ROUT-1062): reads nothing while no router has it enabled.
    quotaAlertTimer ??= setInterval(() => { void runQuotaAlerts() }, 60_000).unref()
  },

  stop() {
    if (sweepTimer) clearInterval(sweepTimer)
    sweepTimer = null
    if (quotaAlertTimer) clearInterval(quotaAlertTimer)
    quotaAlertTimer = null
  },
})
