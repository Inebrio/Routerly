import chalk from 'chalk';
import type { RouterRoutingWarning } from '@routerly/shared';

/** Where a model is billed: provider and connection, as the service reports it. */
function where(providerId: string, connectionId: string): string {
  return `${providerId}/${connectionId}`;
}

function reserve(ids: string[]): string {
  return ids.length ? ` Suggested reserve: ${ids.join(', ')}.` : '';
}

function lineOf(w: RouterRoutingWarning): string {
  switch (w.code) {
    case 'routing_model_shares_subscription':
      return `Routing model ${w.modelId} (${where(w.providerId, w.connectionId)}) shares its subscription with ${w.targetModelIds.join(', ')}: when the quota runs out, routing stops too.${reserve(w.suggestedModelIds)}`;
    case 'routing_model_no_reserve':
      return `Routing model ${w.modelId} (${where(w.providerId, w.connectionId)}) is on a subscription and ${w.reserves === 'none' ? 'has no reserve' : 'every reserve is on the same connection'}.${reserve(w.suggestedModelIds)}`;
    case 'targets_single_subscription':
      return `Every target (${w.targetModelIds.join(', ')}) is on one subscription (${where(w.providerId, w.connectionId)}): when its quota runs out, nothing is left to serve.${reserve(w.suggestedModelIds)}`;
    case 'quota_throttle_no_effect':
      return `Quota throttle has no effect on the order of ${w.targetModelIds.join(', ')} (${where(w.providerId, w.connectionId)}): this router puts quota models last. Turn that off (router edit --no-quota-last-resort) to slow down gradually.`;
    default:
      // A code from a newer server: show it rather than hide it.
      return `Routing warning: ${(w as { code: string }).code}`;
  }
}

/** One text line per warning. A missing field (older server) or `[]` gives no line. */
export function formatRoutingWarnings(warnings?: RouterRoutingWarning[]): string[] {
  return (warnings ?? []).map(lineOf);
}

/** Prints the warnings in yellow, to stdout (`router show`) or stderr (after a write, so `--json` stays valid). */
export function printRoutingWarnings(warnings: RouterRoutingWarning[] | undefined, stream: 'stdout' | 'stderr', indent = ''): void {
  const out = stream === 'stdout' ? console.log : console.error;
  for (const l of formatRoutingWarnings(warnings)) out(chalk.yellow(`${indent}warning: ${l}`));
}
