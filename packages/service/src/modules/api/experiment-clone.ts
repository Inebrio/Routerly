import { randomUUID } from 'node:crypto';
import type { ExperimentConfig, ExperimentVariant } from '@routerly/shared';
import { ConfigUpdateAbort } from '../config/loader.js';
import { generateRouterToken } from '../tokens/router-token.js';

/**
 * True when another experiment already has `name` (trim and case-insensitive).
 * The one rule behind creation and copy; the 409 bodies differ, the comparison does not.
 */
export function experimentNameTaken(experiments: readonly ExperimentConfig[], name: string): boolean {
  const wanted = name.trim().toLowerCase();
  return experiments.some(e => e.name.trim().toLowerCase() === wanted);
}

/** The 409 of an experiment name already in use, in the error contract (`{ error, message, fields }`). */
export function experimentNameTakenAbort(name: string): ConfigUpdateAbort {
  const message = `An experiment named "${name}" already exists`;
  return new ConfigUpdateAbort(409, { error: 'experiment_name_taken', message, fields: [{ path: 'name', message }] });
}

/**
 * What a copy does with each field of an experiment. A field added to `ExperimentConfig` fails to compile
 * here until it is classified: `copied` fields are deep-copied as stored (nothing is defaulted, nothing
 * switched on: a judge that is off stays off), `new` fields are built for the copy, `excluded` ones are
 * the results of the source (verdicts), which the copy starts without.
 */
const COPY_RULE: Record<keyof ExperimentConfig, 'new' | 'excluded' | 'copied'> = {
  id: 'new', name: 'new', tokens: 'new', createdAt: 'new',
  judgeScores: 'excluded',
  description: 'copied', rotation: 'copied', stickyKey: 'copied', variants: 'copied', judge: 'copied', minSamplesPerVariant: 'copied',
};

export interface ExperimentCloneOptions {
  name: string;
  /** False = no token. */
  issueToken?: boolean;
}

/**
 * The copy of `source` and the raw token to show once (when one is issued). Pure: the caller picks the name
 * under the config lock, checks the routers and the judge model and writes. Not carried over: existing tokens,
 * judge verdicts; metrics are read off the usage log by experiment id, so a new id starts empty.
 */
export function cloneExperimentConfig(source: ExperimentConfig, opts: ExperimentCloneOptions): { experiment: ExperimentConfig; rawToken?: string } {
  const rawToken = opts.issueToken !== false ? generateRouterToken() : undefined;
  const copied = Object.fromEntries(
    (Object.keys(source) as (keyof ExperimentConfig)[])
      .filter(k => COPY_RULE[k] === 'copied')
      .map(k => [k, structuredClone(source[k])]),
  );
  // Each variant is its own: the usage log and verdicts of the source are keyed by its variant ids.
  const variants = source.variants.map((v): ExperimentVariant => ({ ...structuredClone(v), id: randomUUID() }));
  const experiment = {
    ...copied,
    id: randomUUID(),
    name: opts.name,
    variants,
    tokens: rawToken === undefined ? [] : [{ id: randomUUID(), token: rawToken, tokenSnippet: rawToken.substring(0, 10), createdAt: new Date().toISOString() }],
    createdAt: new Date().toISOString(),
  } as ExperimentConfig;
  return { experiment, ...(rawToken !== undefined ? { rawToken } : {}) };
}
