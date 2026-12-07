import chalk from 'chalk';
import { DECISION_POLICY_MIN_CONFIDENCE, inertiaConfigIssues, windowPacingConfigIssues, type RouterProfileRef, type RoutingPolicy } from '@routerly/shared';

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

/**
 * Enable or disable one policy in a copy of the list, the body shared by
 * `router routing policy enable|disable` and `profiles policy enable|disable`
 * (ROUT-1216). `--config` is parsed and, for inertia and window-pacing, checked
 * with the same validators as the API; an invalid value exits 1 with the same
 * message as `router routing policy`. Disable keeps the stored config and
 * returns undefined when the policy is not in the list, so the caller can say
 * so without writing.
 */
export function updatePolicyList(policies: RoutingPolicy[], type: string, enabled: boolean, configJson?: string): RoutingPolicy[] | undefined {
  const next = policies.map(p => ({ ...p }));
  const index = next.findIndex(p => p.type === type);
  if (!enabled) {
    if (index === -1) return undefined;
    next[index]!.enabled = false;
    return next;
  }
  let parsedConfig: unknown;
  if (configJson) {
    try {
      parsedConfig = JSON.parse(configJson);
    } catch {
      console.error(chalk.red('Invalid JSON in --config'));
      process.exit(1);
    }
    if ((type === 'window-pacing' || type === 'inertia')) {
      const issues = (type === 'inertia' ? inertiaConfigIssues : windowPacingConfigIssues)(parsedConfig);
      if (issues.length > 0) {
        console.error(chalk.red(`Error: Invalid policy config: ${issues.map(i => `${i.path ? `config.${i.path}` : 'config'}: ${i.message}`).join('; ')}`));
        process.exit(1);
      }
    }
  }
  if (index !== -1) {
    next[index]!.enabled = true;
    if (parsedConfig !== undefined) next[index]!.config = parsedConfig;
  } else {
    next.push({ type: type as RoutingPolicy['type'], enabled: true, ...(parsedConfig !== undefined ? { config: parsedConfig } : {}) });
  }
  return next;
}
