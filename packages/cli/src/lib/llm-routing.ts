import type { RouterConfig, RouterEffectiveRouting, RoutingPolicy } from '@routerly/shared';

export interface LlmRoutingOpts { routingModel?: string; fallbackModels?: string; routingTimeoutMs?: string }

const ids = (csv: string): string[] => csv.split(',').map(s => s.trim()).filter(Boolean);

/**
 * Where `router routing update --routing-model/--fallback-models/--routing-timeout-ms` writes (ROUT-1119): the
 * `llm` policy of the router when it has one (accesa o no), because that is what the policy reads first; without
 * one, the router default (deprecated fields), said in `notes`. Never creates or switches on a policy.
 */
export function applyLlmRoutingOptions(
  router: RouterConfig,
  opts: LlmRoutingOpts,
): { policies: RoutingPolicy[] | undefined; routingModelId: string | undefined; fallbackRoutingModelIds: string[] | undefined; notes: string[] } {
  const notes: string[] = [];
  const base = { policies: router.policies, routingModelId: router.routingModelId, fallbackRoutingModelIds: router.fallbackRoutingModelIds, notes };
  if (opts.routingModel === undefined && opts.fallbackModels === undefined && opts.routingTimeoutMs === undefined) return base;

  let timeoutMs: number | null | undefined; // null = clear
  if (opts.routingTimeoutMs !== undefined) {
    if (opts.routingTimeoutMs === 'none') timeoutMs = null;
    else {
      timeoutMs = Number(opts.routingTimeoutMs);
      if (!Number.isInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > 120_000) {
        throw new Error('--routing-timeout-ms must be an integer between 500 and 120000 (or "none")');
      }
    }
  }
  const profileId = router.routingProfileId ?? router.profileId;
  if (profileId) notes.push(`warning: router is linked to routing profile ${profileId}; the policies of the profile apply, not these settings`);

  const index = (router.policies ?? []).findIndex(p => p.type === 'llm');
  if (index === -1) {
    if (timeoutMs !== undefined) throw new Error('--routing-timeout-ms needs an llm routing policy on the router (add one with `router routing policy add`)');
    notes.push('warning: the router has no llm routing policy; the router default was updated (the policy uses it once it is added)');
    return {
      ...base,
      routingModelId: opts.routingModel ?? router.routingModelId,
      fallbackRoutingModelIds: opts.fallbackModels !== undefined ? ids(opts.fallbackModels) : router.fallbackRoutingModelIds,
    };
  }
  const policies = [...(router.policies ?? [])];
  const policy = policies[index]!;
  const config: Record<string, unknown> = { ...(policy.config as Record<string, unknown> | undefined) };
  if (opts.routingModel !== undefined) config.routingModelId = opts.routingModel;
  if (opts.fallbackModels !== undefined) config.fallbackModelIds = ids(opts.fallbackModels);
  if (timeoutMs === null) delete config.timeoutMs;
  else if (timeoutMs !== undefined) config.timeoutMs = timeoutMs;
  policies[index] = { ...policy, config } as RoutingPolicy;
  return { ...base, policies };
}

/** Lines of `routing show`: the models the llm policy really asks and where each comes from. */
export function llmRoutingLines(router: RouterConfig, eff: RouterEffectiveRouting): string[] {
  const l = eff.llmRouting;
  if (l) {
    return [
      `  Routing model:   ${l.model} (from the ${l.source === 'policy' ? 'llm policy' : 'router default'})`,
      `  Reserve models:  ${l.fallbackModelIds.length ? l.fallbackModelIds.join(', ') : '(none)'}`,
      `  Routing timeout: ${l.timeoutMs !== undefined ? `${l.timeoutMs}ms (whole budget)` : '(each model its own)'}`,
    ];
  }
  const own = eff.policies.find(p => p.type === 'llm')?.config as { routingModelId?: string; fallbackModelIds?: string[]; timeoutMs?: number } | undefined;
  return [
    `  Routing model:   ${own?.routingModelId ?? router.routingModelId ?? '(not set)'} (llm policy not running)`,
    `  Reserve models:  ${(own?.fallbackModelIds ?? router.fallbackRoutingModelIds ?? []).join(', ') || '(none)'}`,
    ...(own?.timeoutMs !== undefined ? [`  Routing timeout: ${own.timeoutMs}ms`] : []),
  ];
}
