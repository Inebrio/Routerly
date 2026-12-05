/** Does a request on this router reach a provider with prompt cache (ROUT-1068)? */
import {
  modelHasPromptCache,
  optimizerCacheMode,
  optimizerSkippedByCache,
  OPTIMIZER_CATALOG,
  PASSTHROUGH_MODEL_ID,
  type OptimizerCacheMode,
  type OptimizerCacheSafety,
  type OptimizerId,
  type RouterConfig,
  type RouterToken,
} from '@routerly/shared'
import { readConfig } from '../config/loader.js'
import { listEffectiveModels } from '../provider/list-effective.js'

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
  'Skipped to keep the prompt cache: this step rewrites the start of the conversation. Allow cache rewrites on the router to run it.'

export interface OptimizerCachePreview {
  mode: OptimizerCacheMode
  steps: Array<{ id: OptimizerId; cacheSafety: OptimizerCacheSafety; skipped: boolean }>
}

/** What prompt cache does to the enabled steps of a router, without running them. Absent = no enabled step. */
export async function previewOptimizerCache(router: RouterConfig, requestedModel: string | undefined): Promise<OptimizerCachePreview | undefined> {
  const enabled = (router.optimizers?.steps ?? []).filter((s) => s.enabled)
  if (enabled.length === 0) return undefined
  const mode = optimizerCacheMode(await requestHasPromptCache(router, undefined, requestedModel), router.allowCacheRewrites)
  return {
    mode,
    steps: enabled.map((s) => ({
      id: s.id,
      cacheSafety: OPTIMIZER_CATALOG[s.id]?.cacheSafety ?? 'tail-only',
      skipped: optimizerSkippedByCache(s.id, mode),
    })),
  }
}
