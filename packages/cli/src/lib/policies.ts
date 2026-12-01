import { DECISION_POLICY_MIN_CONFIDENCE, type RouterProfileRef, type RoutingPolicy } from '@routerly/shared';

/** Intents of the decision policy (mode intents, ROUT-895): `supporto clienti (3 examples) -> a, b, c; sviluppo (2 examples) -> d, e`. */
export function formatIntents(intents: Record<string, { examples?: unknown[]; candidate_models?: unknown[] }>): string {
  return Object.entries(intents)
    .map(([name, def]) => `${name} (${def.examples?.length ?? 0} examples) -> ${(def.candidate_models ?? []).join(', ')}`)
    .join('; ');
}

/** `key=value` list of a policy's settings, readable instead of raw JSON; `-` when it has none. One rendering for `profiles show` and `router show`. */
export function formatPolicyConfig(config: unknown, type?: string): string {
  if (!config || typeof config !== 'object') return '-';
  const parts = Object.entries(config as Record<string, unknown>)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => {
      if (k === 'intents' && typeof v === 'object' && !Array.isArray(v)) return `intents=${formatIntents(v as Record<string, { examples?: unknown[]; candidate_models?: unknown[] }>)}`;
      return `${k}=${Array.isArray(v) && v.every(x => typeof x === 'string') ? v.join(',') : typeof v === 'object' ? JSON.stringify(v) : String(v)}`;
    });
  // The threshold decides when the policy abstains: show the one in force even when not set.
  if (type === 'decision' && !('minConfidence' in config)) parts.push(`minConfidence=${DECISION_POLICY_MIN_CONFIDENCE} (default)`);
  return parts.length ? parts.join(', ') : '-';
}

/** `Label (id, vN)`: how a profile is named on every CLI line. */
export function formatProfileRef(ref: RouterProfileRef): string {
  return `${ref.label} (${ref.id}, v${ref.version})`;
}

/** One line per policy: type, enabled/disabled, settings. */
export function policyLines(policies: RoutingPolicy[]): string[] {
  return policies.map(p => `${p.type} (${p.enabled ? 'enabled' : 'disabled'}) ${formatPolicyConfig(p.config, p.type)}`.trimEnd());
}
