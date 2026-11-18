import type { RouterProfileRef, RoutingPolicy } from '@routerly/shared';

/** `key=value` list of a policy's settings, readable instead of raw JSON; `-` when it has none. One rendering for `profiles show` and `router show`. */
export function formatPolicyConfig(config: unknown): string {
  if (!config || typeof config !== 'object') return '-';
  const parts = Object.entries(config as Record<string, unknown>)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v)}`);
  return parts.length ? parts.join(', ') : '-';
}

/** `Label (id, vN)`: how a profile is named on every CLI line. */
export function formatProfileRef(ref: RouterProfileRef): string {
  return `${ref.label} (${ref.id}, v${ref.version})`;
}

/** One line per policy: type, enabled/disabled, settings. */
export function policyLines(policies: RoutingPolicy[]): string[] {
  return policies.map(p => `${p.type} (${p.enabled ? 'enabled' : 'disabled'}) ${formatPolicyConfig(p.config)}`.trimEnd());
}
