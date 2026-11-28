import { windowPacingConfigIssues, WINDOW_PACING_RANGES, type ContextPolicyConfig, type WindowPacingIssue } from '@routerly/shared';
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
    if (p.type === 'window-pacing' && p.enabled && windowPacingConfigIssues(p.config).length > 0) return `${WP}.errors.invalid`;
    if (p.type === 'context' && p.enabled) {
      const e = contextPolicyError(p.config as ContextPolicyConfig | undefined);
      if (e) return e;
    }
  }
  return undefined;
}

const WP = 'common.routingPolicies.windowPacing';

/** A window-pacing problem ready to show: i18n key and the values it interpolates (same rules as the API and the CLI, from shared). */
export interface WindowPacingProblem { path: string; key: string; params: { field: string; min?: number; max?: number; key?: string } }

const CODE_KEY: Record<WindowPacingIssue['code'], string> = {
  out_of_range: 'outOfRange', not_a_number: 'notANumber', unknown_key: 'unknownKey', invalid_kind: 'invalidKind',
  duplicate_kind: 'duplicateKind', empty_kinds: 'emptyKinds', not_an_object: 'notAnObject',
};

export function windowPacingProblems(config: unknown): WindowPacingProblem[] {
  return windowPacingConfigIssues(config).map(i => {
    const field = i.path.replace(/\[\d+\]$/, '');
    const range = (WINDOW_PACING_RANGES as Record<string, { min: number; max: number }>)[field];
    return { path: field, key: `${WP}.errors.${CODE_KEY[i.code]}`, params: { field, key: field, ...(range ?? {}) } };
  });
}
