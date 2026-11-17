import type { ContextPolicyConfig } from '@routerly/shared';
import type { RoutingPolicy } from '../api';

/** i18n key of the first invalid context-policy field (mirrors the server rules), or undefined. */
export function contextPolicyError(config: ContextPolicyConfig | undefined): string | undefined {
  const { feasibilityRatio: r, compactScore: c } = config ?? {};
  if (r !== undefined && !(Number.isFinite(r) && r > 1)) return 'common.routingPolicies.context.ratioInvalid';
  if (c !== undefined && !(Number.isFinite(c) && c >= 0 && c <= 1)) return 'common.routingPolicies.context.scoreInvalid';
  return undefined;
}

/** First invalid policy config across the list; used by pages to block Save. */
export function policiesConfigError(policies: readonly RoutingPolicy[]): string | undefined {
  for (const p of policies) {
    if (p.type === 'context' && p.enabled) {
      const e = contextPolicyError(p.config as ContextPolicyConfig | undefined);
      if (e) return e;
    }
  }
  return undefined;
}
