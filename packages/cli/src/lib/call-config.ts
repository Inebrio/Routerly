import { readFileSync } from 'node:fs';
import chalk from 'chalk';
import { CALL_DEFAULT_THRESHOLDS, CALL_POLICY_TYPES, CALL_TIERS, callConfigWarnings, callTierFor, effectiveCallPolicies, effectiveCallThresholds } from '@routerly/shared';
import type { AppliedCallConfig, CallConfig, CallPolicy, CallPolicyType, CallSettings } from '@routerly/shared';

/**
 * Reads a `--call-config` / `--from-file` argument: inline JSON, or `@path`
 * to read it from a file. Shape validation is the service's job (400 with
 * details); this only guarantees valid JSON.
 */
export function readCallConfigArg(raw: string): unknown {
  const text = raw.startsWith('@') ? readFileSync(raw.slice(1), 'utf8') : raw;
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`Invalid call configuration JSON: ${(err as Error).message}`);
  }
}

function settingsSummary(s: CallSettings | undefined): string {
  const parts: string[] = [];
  if (s?.effort) parts.push(`effort=${s.effort}`);
  if (s?.maxOutputTokens !== undefined) parts.push(`max-output-tokens=${s.maxOutputTokens}`);
  if (s?.verbosity) parts.push(`verbosity=${s.verbosity}`);
  return parts.length ? parts.join(' ') : chalk.gray('(no settings)');
}

/**
 * Parses `--policies`: the ordered list, first = most relevant. `type`, `type=model`, `type=model@timeoutMs`;
 * a leading `-` keeps the policy in the list but switched off. `default` = the mechanical policy alone.
 * Model ids may contain `:` and `/`, so the separators are `=` and `@`.
 */
export function parseCallPolicies(raw: string): CallPolicy[] | undefined {
  if (raw.trim() === 'default') return undefined;
  return raw.split(',').map(item => {
    const m = /^(-?)([a-z]+)(?:=([^@]+?)(?:@(\d+))?)?$/.exec(item.trim());
    const type = m?.[2];
    if (!m || !(CALL_POLICY_TYPES as readonly string[]).includes(type!)) {
      throw new Error(`--policies: "${item.trim()}" is not valid. Use ${CALL_POLICY_TYPES.join(', ')} (llm and decision need =<model>, optional @<timeoutMs>), "-" before a name to switch it off, or "default".`);
    }
    const config = { ...(m[3] ? { model: m[3] } : {}), ...(m[4] ? { timeoutMs: Number(m[4]) } : {}) };
    return { type: type as CallPolicyType, enabled: m[1] !== '-', ...(Object.keys(config).length ? { config } : {}) };
  });
}

function policiesSummary(cc: CallConfig): string {
  return effectiveCallPolicies(cc)
    .map(p => {
      const label = `${p.type}${p.config?.model ? `=${p.config.model}` : ''}${p.config?.timeoutMs ? `@${p.config.timeoutMs}` : ''}`;
      return p.enabled ? label : chalk.gray(`${label} (off)`);
    })
    .join(' > ');
}

/** Human-readable block shared by `router call-config show` and `profiles show`. */
export function printCallConfig(cc: CallConfig | undefined, indent = '  '): void {
  if (!cc) {
    console.log(`${indent}${chalk.gray('(not configured)')}`);
    return;
  }
  console.log(`${indent}${chalk.gray('Enabled:      ')}${cc.enabled ? chalk.green('yes') : chalk.yellow('no')}`);
  const t = cc.thresholds;
  console.log(`${indent}${chalk.gray('Policies:     ')}${policiesSummary(cc)}${cc.policies ? '' : chalk.gray(' (default)')}`);
  console.log(`${indent}${chalk.gray('Thresholds:   ')}medium from ${t?.mediumFromTokens ?? CALL_DEFAULT_THRESHOLDS.mediumFromTokens} tokens, high from ${t?.highFromTokens ?? CALL_DEFAULT_THRESHOLDS.highFromTokens} tokens`);
  const cv = Object.entries(cc.clientValues ?? {}).map(([k, v]) => `${k}=${v}`);
  console.log(`${indent}${chalk.gray('Client values:')} ${cv.length ? cv.join(', ') : chalk.gray('(keep all)')}`);
  for (const tier of CALL_TIERS) {
    console.log(`${indent}${chalk.gray(`Tier ${tier}:`.padEnd(13))} ${settingsSummary(cc.tiers[tier])}`);
  }
}

/** One cell "low: effort=low max-output-tokens=300", or "-" when no call configuration applied. */
export function appliedCallConfigText(c: AppliedCallConfig | undefined): string {
  if (!c) return '-';
  const settings = settingsSummary(c.applied);
  return `${c.tier}: ${settings}`;
}

/** What the feature is, in the words of the dashboard intro. Shown by `--help` and `show`. */
export const CALL_CONFIG_EXPLANATION = [
  'Call configuration decides HOW the chosen model is called (effort, max output tokens, verbosity) from the estimated size of each request.',
  'It is not a routing policy (policies choose WHICH model answers) and it is not automatic: it does nothing until enabled and at least one setting is filled in. Off by default.',
  'The tier is decided by an ordered list of policies, like the routing policies: tokens (mechanical, always the safe base), llm (a small chat model reads the request) and decision (a decision model). They run in parallel; the first listed weighs most; a policy that fails or is late is left out and the request is never failed.',
  `Mechanical tier: low below the medium threshold (default ${CALL_DEFAULT_THRESHOLDS.mediumFromTokens} input tokens), medium from it or with tools, high from the high threshold (default ${CALL_DEFAULT_THRESHOLDS.highFromTokens}).`,
  'To check it works: `routerly usage` (Call config column) or the call detail / trace entry "router:call-config".',
].join('\n');

/** Non-blocking advice lines for a valid but suspicious configuration. */
export function callConfigWarningLines(cc: CallConfig | undefined): string[] {
  return callConfigWarnings(cc).map(w => w.code === 'low_tier_high_effort'
    ? 'Tier low asks for effort high, the opposite of what low is for. Check that this is intended.'
    : `${w.setting}: tier ${w.lower} is set higher than tier ${w.higher}. Smaller requests get more than larger ones. Check that this is intended.`);
}

/** "A request of N tokens is tier X, called with ...", same rule as the service. */
export function previewCallConfigText(cc: CallConfig, tokens: number, hasTools: boolean): string {
  const tier = callTierFor(tokens, hasTools, cc);
  const { mediumFromTokens, highFromTokens } = effectiveCallThresholds(cc);
  return `A request of ${tokens} input tokens${hasTools ? ' with tools' : ''} is tier ${tier} (medium from ${mediumFromTokens}, high from ${highFromTokens}). It is called with: ${settingsSummary(cc.tiers[tier])}${effectiveCallPolicies(cc).some(p => p.enabled && p.type !== 'tokens') ? '\n(mechanical tier only: the llm and decision policies read the real request and are not simulated here)' : ''}${cc.enabled ? '' : '\n(call configuration is OFF: nothing is changed on the call)'}`;
}
