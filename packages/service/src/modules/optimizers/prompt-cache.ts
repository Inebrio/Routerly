/** Does a request on this router reach a provider with prompt cache (ROUT-1068)? */
import {
  activeCompactor,
  compactorCacheTriggerPercent,
  modelHasPromptCache,
  optimizerCacheMode,
  optimizerSkippedByCache,
  OPTIMIZER_CATALOG,
  PASSTHROUGH_MODEL_ID,
  type OptimizerCachePreview,
  type RouterCacheSettings,
  type RouterConfig,
  type RouterToken,
} from '@routerly/shared'
import { readConfig } from '../config/loader.js'
import { listEffectiveModels, listEffectiveModelsIncludingDisabled } from '../provider/list-effective.js'
import { applyProfiles } from '../routing/profiles/store.js'

/** Models this router can serve; an orchestrator reaches the ones of its candidate routers. */
async function candidateModelIds(router: RouterConfig, token: RouterToken | undefined): Promise<string[]> {
  const own = [...(router.models ?? []), ...(token?.models ?? [])].map((m) => m.modelId)
  if (router.kind !== 'orchestrator') return own
  const wanted = new Set((router.candidates ?? []).map((c) => c.routerId))
  const routers = await readConfig('routers')
  return [...own, ...routers.filter((r) => wanted.has(r.id)).flatMap((r) => (r.models ?? []).map((m) => m.modelId))]
}

/**
 * The requested model decides when Routerly knows it. A virtual or unknown name could be served by
 * any candidate, so one candidate with prompt cache is enough. The pass-through entry forwards to
 * the real OpenAI or Anthropic API, both with prompt cache. If the configuration cannot be read the
 * answer is yes: wrongly keeping a prefix costs some savings, wrongly rewriting it costs the cache.
 */
export async function requestHasPromptCache(
  router: RouterConfig,
  token: RouterToken | undefined,
  requestedModel: string | undefined,
): Promise<boolean> {
  try {
    const byId = new Map((await listEffectiveModels()).map((m) => [m.id, m]))
    const requested = requestedModel ? byId.get(requestedModel) : undefined
    if (requested) return modelHasPromptCache(requested)
    return (await candidateModelIds(router, token)).some((id) => {
      if (id === PASSTHROUGH_MODEL_ID) return true
      const model = byId.get(id)
      return !!model && modelHasPromptCache(model)
    })
  } catch {
    return true
  }
}

export const CACHE_SKIP_REASON =
  'Skipped to keep the prompt cache: this step rewrites the start of the conversation. The router inhibits cache rewrites.'

/** What prompt cache does to the enabled steps of a router, without running them. Absent = no enabled step. */
export async function previewOptimizerCache(router: RouterConfig, requestedModel: string | undefined): Promise<OptimizerCachePreview | undefined> {
  const enabled = (router.optimizers?.steps ?? []).filter((s) => s.enabled)
  if (enabled.length === 0) return undefined
  const mode = optimizerCacheMode(await requestHasPromptCache(router, undefined, requestedModel), router.inhibitCacheRewrites)
  return {
    mode,
    steps: enabled.map((s) => ({
      id: s.id,
      cacheSafety: OPTIMIZER_CATALOG[s.id]?.cacheSafety ?? 'tail-only',
      skipped: optimizerSkippedByCache(s.id, mode),
    })),
  }
}

/** The cache inhibitions of a router and what they hold back (ROUT-1070): API, CLI and MCP read this. */
export async function routerCacheSettings(router: RouterConfig): Promise<RouterCacheSettings> {
  const effective = await applyProfiles(router)
  const kind = effective.kind ?? 'router'
  const byId = new Map((await listEffectiveModelsIncludingDisabled()).map((m) => [m.id, m]))
  const models = kind === 'orchestrator' ? [] : (effective.models ?? []).map(({ modelId }) => {
    const model = byId.get(modelId)
    return { modelId, hasPromptCache: modelId === PASSTHROUGH_MODEL_ID ? true : model ? modelHasPromptCache(model) : null }
  })
  const optimizers = await previewOptimizerCache(effective, undefined)
  const inhibitCacheRewrites = effective.inhibitCacheRewrites === true
  const cfg = kind === 'router' ? activeCompactor(effective.compactor) : undefined
  const runs = cfg && cfg.mode !== 'never' && cfg.policies?.some((p) => p.enabled) ? cfg : undefined
  // `if-needed` already waits for the limit: the cache holds nothing back there.
  const waits = !!runs && inhibitCacheRewrites && runs.mode !== 'if-needed' && models.some((m) => m.hasPromptCache === true)
  return {
    inhibitCacheRewrites,
    inhibitCostlierModels: effective.inhibitCostlierModels === true,
    models,
    ...(optimizers ? { optimizers } : {}),
    ...(runs ? { compactor: { mode: runs.mode, waitsForLimit: waits, ...(waits ? { triggerPercent: compactorCacheTriggerPercent(runs) } : {}) } } : {}),
  }
}
