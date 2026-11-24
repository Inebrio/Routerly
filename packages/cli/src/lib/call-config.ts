import { readFileSync } from 'node:fs';
import chalk from 'chalk';
import { CALL_DEFAULT_THRESHOLDS, CALL_MODEL_POLICY_TYPES, CALL_POLICY_MODES, CALL_POLICY_TYPES, CALL_TIERS, callConfigWarnings, callTierFor, effectiveCallPolicies, effectiveCallThresholds } from '@routerly/shared';
import type { AppliedCallConfig, CallConfig, CallPolicy, CallPolicyMode, CallPolicyType, CallSettings } from '@routerly/shared';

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
      throw new Error(`--policies: "${item.trim()}" is not valid. Use ${CALL_POLICY_TYPES.join(', ')} (llm and decision need =<model>, reserves after \">\" as in llm=a>b>c, optional @<timeoutMs>), "-" before a name to switch it off, or "default".`);
    }
    // `a>b>c`: a is the main model, b and c the reserves tried in this order.
    const [model, ...fallbackModelIds] = (m[3] ?? '').split('>').map(x => x.trim());
    if (m[3] && (!model || fallbackModelIds.some(x => !x))) throw new Error(`--policies: "${item.trim()}" has an empty model between ">".`);
    const config = { ...(model ? { model } : {}), ...(fallbackModelIds.length ? { fallbackModelIds } : {}), ...(m[4] ? { timeoutMs: Number(m[4]) } : {}) };
    return { type: type as CallPolicyType, enabled: m[1] !== '-', ...(Object.keys(config).length ? { config } : {}) };
  });
}

/**
 * Applies `--policy-mode llm=values,decision=tier` to the (effective) policy list. Only model policies have a mode;
 * a type that is not in the list is an error, so a typo never silently does nothing.
 */
export function applyPolicyModes(cc: CallConfig, raw: string): CallPolicy[] {
  const policies = effectiveCallPolicies(cc).map(p => ({ ...p, ...(p.config ? { config: { ...p.config } } : {}) }));
  for (const item of raw.split(',')) {
    const m = /^([a-z]+)=([a-z]+)$/.exec(item.trim());
    if (!m || !CALL_MODEL_POLICY_TYPES.includes(m[1] as CallPolicyType) || !(CALL_POLICY_MODES as readonly string[]).includes(m[2]!)) {
      throw new Error(`--policy-mode: "${item.trim()}" is not valid. Use <${CALL_MODEL_POLICY_TYPES.join('|')}>=<${CALL_POLICY_MODES.join('|')}>, e.g. llm=values. Only model policies have a mode.`);
    }
    const p = policies.find(x => x.type === m[1]);
    if (!p) throw new Error(`--policy-mode: policy "${m[1]}" is not in the list; add it with --policies first.`);
    const mode = m[2] as CallPolicyMode;
    if (mode === 'tier') { if (p.config) delete p.config.mode; } else p.config = { ...p.config, mode };
  }
  return policies;
}

function policiesSummary(cc: CallConfig): string {
  return effectiveCallPolicies(cc)
    .map(p => {
      const label = `${p.type}${p.config?.model ? `=${[p.config.model, ...(p.config.fallbackModelIds ?? [])].join('>')}` : ''}${p.config?.timeoutMs ? `@${p.config.timeoutMs}` : ''}${p.config?.mode === 'values' ? ' (values)' : ''}`;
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
  console.log(`${indent}${chalk.gray('Output:       ')}${outputThresholdsText(cc)}`);
  const cv = Object.entries(cc.clientValues ?? {}).map(([k, v]) => `${k}=${v}`);
  console.log(`${indent}${chalk.gray('Client values:')} ${cv.length ? cv.join(', ') : chalk.gray('(keep all)')}`);
  for (const tier of CALL_TIERS) {
    console.log(`${indent}${chalk.gray(`Tier ${tier}:`.padEnd(13))} ${settingsSummary(cc.tiers[tier])}`);
  }
}

function outputThresholdsText(cc: CallConfig): string {
  const { mediumFromOutputTokens: mo, highFromOutputTokens: ho } = cc.thresholds ?? {};
  if (mo === undefined && ho === undefined) return chalk.gray('(not used: only input tokens count)');
  return [mo !== undefined ? `medium from ${mo}` : '', ho !== undefined ? `high from ${ho}` : ''].filter(Boolean).join(', ') + ' output tokens requested by the client';
}

/** One cell "low: effort=low max-output-tokens=300", or "-" when no call configuration applied. */
export function appliedCallConfigText(c: AppliedCallConfig | undefined): string {
  if (!c) return '-';
  const settings = settingsSummary(c.applied);
  return `${c.tier}${c.valuesCombined ? ' (values combined)' : ''}: ${settings}`;
}

/** Lines describing the `router:call-config` trace entry: each policy with its answer and proposal, the combined values. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- trace details are untyped JSON
export function callConfigTraceLines(d: any): string[] {
  const out = [`Tier: ${String(d?.tier ?? '-')} (${String(d?.source ?? '-')})${d?.fallback ? ' - no policy answered, mechanical tier used' : ''}`];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- trace details are untyped JSON
  for (const p of (d?.policies ?? []) as any[]) {
    const answer = p.status === 'ok' ? `tier ${String(p.tier)}` : `${String(p.status)}${p.error ? ` (${String(p.error)})` : ''}`;
    const adjusted = Object.entries(p.adjusted ?? {}).map(([k, v]) => `${k} ${String(v)}`).join(', ');
    const proposal = p.mode === 'values' ? ` proposed: ${settingsSummary(p.proposed)}${adjusted ? ` [${adjusted}]` : ''}` : '';
    const tried = (p.attempts ?? []) as { model: string; status: string; reason?: string }[];
    if (tried.length > 1) out.push(`  ${String(p.type)} tried: ${tried.map(a => `${a.model} ${a.status}${a.reason ? ` (${a.reason})` : ''}`).join(' > ')}`);
    out.push(`  ${String(p.type)} (weight ${String(p.weight)}${p.mode === 'values' ? ', values' : ''}): ${answer}${proposal}`);
  }
  out.push(`${d?.valuesCombined ? 'Values combined from the policies' : 'Values of the tier'}: ${settingsSummary(d?.desired)}`);
  for (const w of (d?.warnings ?? []) as string[]) if (w === 'low_tier_high_effort') out.push('Warning: tier low with effort high (applied, not blocked).');
  return out;
}

/** What the feature is, in the words of the dashboard intro. Shown by `--help` and `show`. */
export const CALL_CONFIG_EXPLANATION = [
  'Call configuration decides HOW the chosen model is called (effort, max output tokens, verbosity) from the estimated size of each request.',
  'It is not a routing policy (policies choose WHICH model answers) and it is not automatic: it does nothing until enabled and at least one setting is filled in. Off by default.',
  'The tier is decided by an ordered list of policies, like the routing policies: tokens (mechanical, always the safe base), llm (a small chat model reads the request) and decision (a decision model). They run in parallel; the first listed weighs most; a policy that fails or is late is left out and the request is never failed.',
  `Mechanical tier: low below the medium threshold (default ${CALL_DEFAULT_THRESHOLDS.mediumFromTokens} input tokens), medium from it or with tools, high from the high threshold (default ${CALL_DEFAULT_THRESHOLDS.highFromTokens}).`,
  'Optional output thresholds also count the output tokens the client asks for (max_tokens); the higher tier wins.',
  'A model policy in "values" mode also proposes effort, max output tokens and verbosity inside the range of your tier columns; the proposals are combined by position like the tiers.',
  'To check it works: `routerly report calls` (Call config column) or `routerly report call-config <id>` (each policy and its proposal).',
].join('\n');

/** Non-blocking advice lines for a valid but suspicious configuration. */
export function callConfigWarningLines(cc: CallConfig | undefined): string[] {
  return callConfigWarnings(cc).map(w => {
    switch (w.code) {
      case 'low_tier_high_effort': return 'Tier low asks for effort high, the opposite of what low is for. Check that this is intended.';
      case 'tier_inverted': return `${w.setting}: tier ${w.lower} is set higher than tier ${w.higher}. Smaller requests get more than larger ones. Check that this is intended.`;
      case 'values_nothing_to_propose': return `${w.policy} is in values mode but no tier column sets a value: it has nothing to propose and only chooses the tier.`;
      case 'values_single_cap': return `${w.policy} is in values mode but only one tier sets max output tokens (${w.value}): the model cannot change it.`;
    }
  });
}

/** "A request of N tokens is tier X, called with ...", same rule as the service. */
export function previewCallConfigText(cc: CallConfig, tokens: number, hasTools: boolean, outputTokens?: number): string {
  const tier = callTierFor(tokens, hasTools, cc, outputTokens);
  const { mediumFromTokens, highFromTokens } = effectiveCallThresholds(cc);
  return `A request of ${tokens} input tokens${hasTools ? ' with tools' : ''}${outputTokens !== undefined ? ` asking for ${outputTokens} output tokens` : ''} is tier ${tier} (medium from ${mediumFromTokens}, high from ${highFromTokens}). It is called with: ${settingsSummary(cc.tiers[tier])}${effectiveCallPolicies(cc).some(p => p.enabled && p.type !== 'tokens') ? '\n(mechanical tier only: the llm and decision policies, in tier and values mode, read the real request and are not simulated here; see Test and Usage)' : ''}${cc.enabled ? '' : '\n(call configuration is OFF: nothing is changed on the call)'}`;
}
