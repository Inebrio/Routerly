import chalk from 'chalk';
import type { TimelineEvent, TraceEntry } from '@routerly/shared';
import { compatTraceLine } from './call-config.js';

/** One line for a `router:fallback` trace entry (ROUT-1066): which model failed and what the loop did next. */
export function fallbackTraceLine(details: unknown): string {
  const d = (details ?? {}) as { model?: unknown; action?: unknown; strategy?: unknown; reason?: unknown; retry?: unknown; waitMs?: unknown; quotaModel?: unknown; skipped?: unknown; pause?: { connection?: unknown; until?: unknown; reason?: unknown; window?: unknown } };
  const next: Record<string, string> = {
    next: 'moved to the next model',
    retry: `retry ${String(d.retry ?? '?')} of the same model${d.waitMs === undefined ? '' : ` after ${String(d.waitMs)} ms`}`,
    abort: 'stopped, no other model tried',
    exhausted: 'no other model to try',
  };
  const why = d.reason === undefined || d.reason === 'error' ? 'reason not specified' : String(d.reason);
  // ROUT-1034: the account limit of a connection pauses all its models; the date is local, as on the dashboard.
  const p = d.pause;
  const limit = p ? [p.reason === 'provider-limit' ? 'provider limit' : null, p.window ? `window ${String(p.window)}` : null].filter(Boolean).join(', ') : '';
  const pause = p ? `connection ${String(p.connection ?? '-')} paused`
    + (typeof p.until === 'number' ? ` until ${new Date(p.until).toLocaleString('sv-SE')}` : '') + (limit ? ` (${limit})` : '') : '';
  const what = d.skipped === true ? `skipped without a call${pause ? `, ${pause}` : ''}` : `failed (${why})`;
  return `Fallback: ${String(d.model ?? '-')} ${what}, ${next[String(d.action)] ?? String(d.action ?? '-')}`
    + (d.strategy ? ` [strategy ${String(d.strategy)}]` : '')
    + (pause && d.skipped !== true ? chalk.yellow(` - ${pause}`) : '')
    // Only a trace that says so: `false` and absent claim nothing.
    + (d.quotaModel === true ? chalk.yellow(' - fallback onto a quota model') : '');
}

/** One line for a `router:quota-selected` trace entry (ROUT-1049): a quota model was chosen, and why. */
export function quotaSelectedTraceLine(details: unknown): string {
  const d = (details ?? {}) as { model?: unknown; reason?: unknown; cause?: unknown };
  const quota: Record<string, string> = { subscription: 'subscription', flag: 'marked as quota-based', 'declared-window': 'declared quota window' };
  const why: Record<string, string> = {
    requested: 'the client named it',
    'tool-loop': 'kept for the tool steps of the task',
    'only-candidate': 'only model able to serve the request',
    'no-alternative': 'no other model available ahead of it',
    ranked: 'ranked first by the router, quota models last is off',
  };
  return chalk.yellow(`Quota model chosen: ${String(d.model ?? '-')}`)
    + ` (${quota[String(d.reason)] ?? String(d.reason ?? '-')}), ${why[String(d.cause)] ?? String(d.cause ?? '-')}`;
}

/** What prompt cache meant for one trace entry (ROUT-1071): a cached prefix rewritten, or a step skipped to keep it. */
export function cacheTraceLine(entry: Pick<TraceEntry, 'message' | 'details'>): string | null {
  const d = (entry.details ?? {}) as { id?: unknown; reason?: unknown; cacheRewrite?: unknown; modelId?: unknown; tokensBefore?: unknown; tokensAfter?: unknown };
  if (entry.message === 'compactor:check' && d.cacheRewrite === true) {
    return chalk.yellow('Cache rewrite:') + ` the compactor rewrote the cached prefix of ${String(d.modelId ?? '-')} (${String(d.tokensBefore ?? '-')} -> ${String(d.tokensAfter ?? '-')} tokens)`;
  }
  if (entry.message === 'optimizer:step' && d.reason === 'prompt-cache') return `Optimizer ${String(d.id ?? '-')} skipped to keep the prompt cache`;
  return null;
}

/**
 * The quota models chosen, the fallback decisions, the reasoning turned off and the prompt cache effects of one request, in trace order. Every record of
 * a request carries the trace of the whole request, so the longest one is read and no line repeats.
 */
export function requestTraceLines(events: TimelineEvent[]): string[] {
  const trace = events.reduce<TraceEntry[]>((longest, e) => ((e.trace?.length ?? 0) > longest.length ? e.trace! : longest), []);
  return trace.flatMap((e) => {
    const line = e.message === 'router:fallback' ? fallbackTraceLine(e.details)
      : e.message === 'compat:thinking-disabled' || e.message === 'compat:effort-adjusted' ? compatTraceLine(e.details, e.message)
        : e.message === 'router:quota-selected' ? quotaSelectedTraceLine(e.details)
          : cacheTraceLine(e);
    // Under an Orchestrator the entry says which candidate Router it belongs to.
    return line === null ? [] : [`${e.router?.name ? `[${e.router.name}] ` : ''}${line}`];
  });
}
