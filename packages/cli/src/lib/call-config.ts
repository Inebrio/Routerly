import { readFileSync } from 'node:fs';
import chalk from 'chalk';
import { CALL_DEFAULT_THRESHOLDS, CALL_MODEL_POLICY_TYPES, CALL_POLICY_MODES, CALL_POLICY_TYPES, CALL_TIERS, callConfigInactiveReason, callConfigWarnings, callTierFor, effectiveCallPolicies, effectiveCallThresholds } from '@routerly/shared';
import type { AppliedCallConfig, CallConfig, CallPolicy, CallPolicyMode, CallPolicyType, CallSettings, CallTier } from '@routerly/shared';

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

/** `--fixed-effort on|off` (ROUT-1253). Checked before any API call. */
export function parseFixedEffort(raw: string): boolean {
  if (raw === 'on') return true;
  if (raw === 'off') return false;
  throw new Error(`--fixed-effort must be on or off, not "${raw}".`);
}

/**
 * Sets `fixedEffortPerTask` on `cc` (in place) and returns the lines to print. Priority: `flag` > the field in the given JSON
 * (`fromJson`) > first enable: a configuration created now (`hadSaved` false) and enabled starts with it on, as in the
 * dashboard. An existing configuration without the field stays off (absent is off, L12).
 */
export function applyFixedEffort(cc: CallConfig, opts: { flag: boolean | undefined; hadSaved: boolean; fromJson: boolean }): string[] {
  let note = '';
  if (opts.flag !== undefined) cc.fixedEffortPerTask = opts.flag;
  else if (opts.hadSaved || opts.fromJson || !cc.enabled) return [];
  else {
    cc.fixedEffortPerTask = true;
    note = ' (set on first enable; turn off with --fixed-effort off)';
  }
  const lines = [`Fixed effort per task: ${cc.fixedEffortPerTask ? 'on' : 'off'}${note}`];
  const effortManaged = CALL_TIERS.some(t => cc.tiers?.[t]?.effort !== undefined) || cc.clientValues?.effort === 'override';
  if (cc.fixedEffortPerTask && !effortManaged) lines.push('No tier sets an effort: the option applies once one does.');
  if (!cc.enabled) lines.push('Saved; the call configuration is off, so it does not apply yet.');
  return lines;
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
 * a leading `-` keeps the policy in the list but switched off. `none` = no policy (the request is not touched).
 * Model ids may contain `:` and `/`, so the separators are `=` and `@`.
 */
export function parseCallPolicies(raw: string): CallPolicy[] {
  if (raw.trim() === 'default') throw new Error('--policies: "default" is no longer accepted: there is no default policy any more. Use tokens or none.');
  if (raw.trim() === 'none') return [];
  return raw.split(',').map(item => {
    const m = /^(-?)([a-z]+)(?:=([^@]+?)(?:@(\d+))?)?$/.exec(item.trim());
    const type = m?.[2];
    if (!m || !(CALL_POLICY_TYPES as readonly string[]).includes(type!)) {
      throw new Error(`--policies: "${item.trim()}" is not valid. Use ${CALL_POLICY_TYPES.join(', ')} (llm and decision need =<model>, reserves after \">\" as in llm=a>b>c, optional @<timeoutMs>), "-" before a name to switch it off, or "none".`);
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
  console.log(`${indent}${chalk.gray('Policies:     ')}${policiesSummary(cc) || chalk.gray('(none on)')}`);
  console.log(`${indent}${chalk.gray('Thresholds:   ')}medium from ${t?.mediumFromTokens ?? CALL_DEFAULT_THRESHOLDS.mediumFromTokens} tokens, high from ${t?.highFromTokens ?? CALL_DEFAULT_THRESHOLDS.highFromTokens} tokens`);
  console.log(`${indent}${chalk.gray('Output:       ')}${outputThresholdsText(cc)}`);
  const cv = Object.entries(cc.clientValues ?? {}).map(([k, v]) => `${k}=${v}`);
  console.log(`${indent}${chalk.gray('Client values:')} ${cv.length ? cv.join(', ') : chalk.gray('(keep all)')}`);
  console.log(`${indent}${chalk.gray('Fixed effort: ')} ${cc.fixedEffortPerTask === true ? chalk.green('on') : 'off'}${chalk.gray(' (per task: tool steps keep the effort of the first round)')}`);
  for (const tier of CALL_TIERS) {
    console.log(`${indent}${chalk.gray(`Tier ${tier}:`.padEnd(13))} ${settingsSummary(cc.tiers[tier])}`);
  }
}

function outputThresholdsText(cc: CallConfig): string {
  const { mediumFromOutputTokens: mo, highFromOutputTokens: ho } = cc.thresholds ?? {};
  if (mo === undefined && ho === undefined) return chalk.gray('(not used: only input tokens count)');
  return [mo !== undefined ? `medium from ${mo}` : '', ho !== undefined ? `high from ${ho}` : ''].filter(Boolean).join(', ') + ' output tokens requested by the client';
}

/** Why a configured setting was not sent, in words (same reasons as the dashboard). */
export function skipReasonText(reason: string): string {
  return ({
    client_kept: 'client value kept',
    unsupported: 'not supported by the model',
    invalid: 'invalid value',
    tools_unsupported: 'the model takes no effort in a request with tools',
  } as Record<string, string>)[reason] ?? reason;
}

/** Where the round's effort came from under fixed effort per task (ROUT-1132); an unknown code is never printed raw. */
export function effortReasonText(reason: string): string {
  return ({
    first_round: 'set by the first step of the task',
    remembered: 'kept from the task',
    changed: 'decided again: configuration changed',
    not_remembered: 'not remembered, decided normally',
  } as Record<string, string>)[reason] ?? 'reason not recognized';
}

/** One cell "low: effort=low max-output-tokens=300", or "-" when no call configuration applied. */
export function appliedCallConfigText(c: AppliedCallConfig | undefined): string {
  if (!c) return '-';
  const settings = settingsSummary(c.applied);
  const skipped = c.skipped?.length ? `; not sent: ${c.skipped.map(s => `${s.setting} (${skipReasonText(s.reason)})`).join(', ')}` : '';
  const effort = c.effortReason ? `; effort ${effortReasonText(c.effortReason)}` : '';
  return `${c.tier}${c.valuesCombined ? ' (values combined)' : ''}: ${settings}${skipped}${effort}`;
}

/** The `compat:*` trace entries `compatTraceLine` words. */
export const COMPAT_MESSAGES = ['compat:thinking-disabled', 'compat:effort-adjusted', 'compat:reasoning-passback', 'compat:reasoning-removed'];

const PASSBACK_SOURCE: Record<string, string> = { client: 'the client', gateway: "the gateway's memory", both: "the client and the gateway's memory" };

export const passbackText = (source: unknown, turns: unknown): string =>
  `${String(turns)} earlier turn${turns === 1 ? '' : 's'}, from ${PASSBACK_SOURCE[String(source)] ?? String(source)}`;

export const reasoningRemovedText = (reason: unknown): string =>
  reason === 'upstream_refused' ? 'the provider refused the request with it, retried once without it' : 'the model has no thinking';

/**
 * One line for a `compat:*` trace entry: the provider's thinking was turned off (ROUT-1057, `compat:thinking-disabled`),
 * the effort was changed because the model takes none with tools (ROUT-1127, `compat:effort-adjusted`), or the
 * earlier turns' reasoning was sent back or removed (ROUT-1046), and why.
 */
export function compatTraceLine(details: unknown, message = 'compat:thinking-disabled'): string {
  const d = (details ?? {}) as { modelId?: unknown; reason?: unknown; requested?: unknown; sent?: unknown; source?: unknown; turns?: unknown };
  const of = d.modelId ? ` (${String(d.modelId)})` : '';
  if (message === 'compat:reasoning-passback') return `Reasoning sent back${of}: ${passbackText(d.source, d.turns)}`;
  if (message === 'compat:reasoning-removed') return `Reasoning removed${of}: ${reasoningRemovedText(d.reason)}`;
  if (message === 'compat:effort-adjusted') {
    const change = `${d.requested !== undefined ? `asked effort ${String(d.requested)}` : 'no effort asked'}, sent ${d.sent !== undefined ? String(d.sent) : 'none (field removed)'}`;
    const why = d.reason === 'upstream_400_retry'
      ? 'the provider refused function tools with a reasoning effort, retried once with effort none'
      : 'the model takes no reasoning effort in a request with tools';
    return `Effort adjusted${d.modelId ? ` (${String(d.modelId)})` : ''}: ${change}; ${why}`;
  }
  const why = d.reason === 'upstream_400_retry'
    ? 'the provider refused the request about reasoning_content, retried once with thinking off'
    : 'a tool-call turn came back without its reasoning, thinking turned off for this call';
  return `Thinking off${d.modelId ? ` (${String(d.modelId)})` : ''}: ${why}`;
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
  if (d?.effortReason) out.push(`Fixed effort: ${effortReasonText(String(d.effortReason))}`);
  for (const w of (d?.warnings ?? []) as string[]) if (w === 'low_tier_high_effort') out.push('Warning: tier low with effort high (applied, not blocked).');
  return out;
}

/** What the feature is, in the words of the dashboard intro. Shown by `--help` and `show`. */
export const CALL_CONFIG_EXPLANATION = [
  'Call configuration decides HOW the chosen model is called (effort, max output tokens, verbosity) from the estimated size of each request.',
  'It is not a routing policy (policies choose WHICH model answers) and it is not automatic: it does nothing until enabled, at least one setting is filled in and at least one policy is turned on. No policy is on by default.',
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
      case 'no_policy_enabled': return 'The call configuration is on but no policy is enabled: requests are sent unchanged. Turn one on, e.g. --policies tokens.';
      case 'values_nothing_to_propose': return `${w.policy} is in values mode but no tier column sets a value: it has nothing to propose and only chooses the tier.`;
      case 'values_single_cap': return `${w.policy} is in values mode but only one tier sets max output tokens (${w.value}): the model cannot change it.`;
    }
  });
}

/**
 * What a request of this size would get, same rule as the service. `reason` says why nothing changes
 * (`off`, `no_policy`); otherwise `tier` and `applied` are filled. The llm and decision policies are not simulated.
 */
export function previewCallConfig(cc: CallConfig, tokens: number, hasTools: boolean, outputTokens?: number): { reason: 'off' | 'no_policy' | null; tier: CallTier | null; applied: CallSettings | null } {
  const reason = callConfigInactiveReason(cc);
  if (reason) return { reason, tier: null, applied: null };
  const tier = callTierFor(tokens, hasTools, cc, outputTokens);
  return { reason: null, tier, applied: cc.tiers[tier] ?? {} };
}

/** "A request of N tokens is tier X, called with ...", same rule as the service. */
export function previewCallConfigText(cc: CallConfig, tokens: number, hasTools: boolean, outputTokens?: number): string {
  const p = previewCallConfig(cc, tokens, hasTools, outputTokens);
  if (p.reason === 'off') return 'Call configuration is OFF: nothing is changed on the call.';
  if (p.reason === 'no_policy') return 'No policy is enabled: the request is sent unchanged.';
  const { mediumFromTokens, highFromTokens } = effectiveCallThresholds(cc);
  return `A request of ${tokens} input tokens${hasTools ? ' with tools' : ''}${outputTokens !== undefined ? ` asking for ${outputTokens} output tokens` : ''} is tier ${p.tier} (medium from ${mediumFromTokens}, high from ${highFromTokens}). It is called with: ${settingsSummary(p.applied ?? undefined)}${effectiveCallPolicies(cc).some(pol => pol.enabled && pol.type !== 'tokens') ? '\n(mechanical tier only: the llm and decision policies, in tier and values mode, read the real request and are not simulated here; see the test and usage pages in the dashboard)' : ''}`;
}
