import { readFileSync } from 'node:fs';
import chalk from 'chalk';
import { CALL_DEFAULT_THRESHOLDS, CALL_TIERS, callConfigWarnings, callTierFor, effectiveCallThresholds } from '@routerly/shared';
import type { AppliedCallConfig, CallConfig, CallSettings } from '@routerly/shared';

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

/** Human-readable block shared by `router call-config show` and `profiles show`. */
export function printCallConfig(cc: CallConfig | undefined, indent = '  '): void {
  if (!cc) {
    console.log(`${indent}${chalk.gray('(not configured)')}`);
    return;
  }
  console.log(`${indent}${chalk.gray('Enabled:      ')}${cc.enabled ? chalk.green('yes') : chalk.yellow('no')}`);
  const t = cc.thresholds;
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
  `Tier per request: low below the medium threshold (default ${CALL_DEFAULT_THRESHOLDS.mediumFromTokens} input tokens), medium from it or with tools, high from the high threshold (default ${CALL_DEFAULT_THRESHOLDS.highFromTokens}).`,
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
  return `A request of ${tokens} input tokens${hasTools ? ' with tools' : ''} is tier ${tier} (medium from ${mediumFromTokens}, high from ${highFromTokens}). It is called with: ${settingsSummary(cc.tiers[tier])}${cc.enabled ? '' : '\n(call configuration is OFF: nothing is changed on the call)'}`;
}
