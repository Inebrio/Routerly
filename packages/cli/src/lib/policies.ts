import chalk from 'chalk';
import { DECISION_POLICY_MIN_CONFIDENCE, inertiaConfigIssues, inertiaModeOf, inertiaPolicyIssues, windowPacingConfigIssues, type RouterProfileRef, type RoutingPolicy } from '@routerly/shared';

/** Intents of the decision policy (mode intents, ROUT-895): `supporto clienti (3 examples) -> a, b, c; sviluppo (2 examples) -> d, e`. */
export function formatIntents(intents: Record<string, { examples?: unknown[]; candidate_models?: unknown[] }>): string {
  return Object.entries(intents)
    .map(([name, def]) => `${name} (${def.examples?.length ?? 0} examples) -> ${(def.candidate_models ?? []).join(', ')}`)
    .join('; ');
}

/** `key=value` list of a policy's settings, readable instead of raw JSON; `-` when it has none. One rendering for `profiles show` and `router show`. */
export function formatPolicyConfig(config: unknown, type?: string, enabled = true): string {
  // An enabled inertia saved before the mode was required scores only (ROUT-1265): say so once, on the mode itself.
  const inertiaNoMode = type === 'inertia' && !inertiaModeOf(config);
  const modeNote = `${enabled ? 'scores only; ' : ''}choose always or savings`;
  const noMode = inertiaNoMode && enabled ? [`mode=none (${modeNote})`] : [];
  if (!config || typeof config !== 'object') return noMode[0] ?? '-';
  const parts = Object.entries(config as Record<string, unknown>)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => {
      if (k === 'intents' && typeof v === 'object' && !Array.isArray(v)) return `intents=${formatIntents(v as Record<string, { examples?: unknown[]; candidate_models?: unknown[] }>)}`;
      const text = `${k}=${Array.isArray(v) && v.every(x => typeof x === 'string') ? v.join(',') : typeof v === 'object' ? JSON.stringify(v) : String(v)}`;
      return inertiaNoMode && k === 'mode' ? `${text} (not valid; ${modeNote})` : text;
    });
  // The threshold decides when the policy abstains: show the one in force even when not set.
  if (type === 'decision' && !('minConfidence' in config)) parts.push(`minConfidence=${DECISION_POLICY_MIN_CONFIDENCE} (default)`);
  if (!parts.some(p => p.startsWith('mode='))) parts.push(...noMode);
  return parts.length ? parts.join(', ') : '-';
}

/** `Label (id, vN)`: how a profile is named on every CLI line. */
export function formatProfileRef(ref: RouterProfileRef): string {
  return `${ref.label} (${ref.id}, v${ref.version})`;
}

/** One line per policy: type, enabled/disabled, settings. */
export function policyLines(policies: RoutingPolicy[]): string[] {
  return policies.map(p => `${p.type} (${p.enabled ? 'enabled' : 'disabled'}) ${formatPolicyConfig(p.config, p.type, p.enabled)}`.trimEnd());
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
    return checkInertia(next, type);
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
  return checkInertia(next, type);
}

/** The API refuses the whole list when an enabled inertia entry has no mode (ROUT-1270): say so before the PUT. */
function checkInertia(list: RoutingPolicy[], touched: string): RoutingPolicy[] {
  const inertia = list.find(p => p.type === 'inertia');
  const issues = inertia ? inertiaPolicyIssues(inertia) : [];
  if (issues.length > 0) {
    const prefix = touched === 'inertia' ? '' : 'inertia ';
    console.error(chalk.red(`Error: Invalid policy config: ${issues.map(i => `${prefix}${i.path ? `config.${i.path}` : 'config'}: ${i.message}`).join('; ')}`));
    console.error(`Set the inertia mode with --config '{"mode":"always"}' or '{"mode":"savings"}' on the inertia policy.`);
    process.exit(1);
  }
  return list;
}
