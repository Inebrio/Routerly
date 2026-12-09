import type { ExperimentConfig, ExperimentPickReason, ExperimentVariant, RouterConfig, RouterToken } from '@routerly/shared';
import { readConfig } from '../config/loader.js';
import { touchLastUsed } from '../config/touch-last-used.js';
import { findAllByToken, warnDuplicateMatchOnce } from '../tokens/router-token.js';
import { pickVariant, type RotationInput } from './rotation.js';

/**
 * Outcome of authenticating an incoming bearer against the experiments (T71).
 *
 * `null` from the resolver means "not an experiment token", which is the normal
 * case and lets the caller fall through to its own invalid-token answer.
 */
export type ExperimentResolution =
  | { status: 'ok'; experiment: ExperimentConfig; token: RouterToken; variant: ExperimentVariant; pick: ExperimentPickReason; router: RouterConfig }
  | { status: 'expired'; experiment: ExperimentConfig }
  | { status: 'misconfigured'; experiment: ExperimentConfig };

/** Find the experiment owning this bearer, in constant time like routers (every stored token is compared). */
export async function resolveExperimentByToken(
  incomingToken: string,
): Promise<{ experiment: ExperimentConfig; token: RouterToken } | null> {
  const experiments = await readConfig('experiments');
  const hits = experiments.flatMap(experiment => findAllByToken(experiment.tokens ?? [], incomingToken).map(token => ({ experiment, token })));
  if (hits.length > 1) warnDuplicateMatchOnce(hits.map(h => `experiment ${h.experiment.id} token ${h.token.id}`));
  return hits[0] ?? null;
}

/**
 * Authenticate a bearer as an experiment token and pick the variant this
 * request runs on. Returns null when the token belongs to no experiment.
 *
 * An experiment routes traffic from the moment it exists: there is no start
 * step, so the only reasons to refuse are an expired token or variants that no
 * longer point at an existing router.
 */
export async function resolveExperimentRequest(
  incomingToken: string,
  input: RotationInput,
): Promise<ExperimentResolution | null> {
  const found = await resolveExperimentByToken(incomingToken);
  if (!found) return null;
  const { experiment, token } = found;

  if (token.expiresAt && new Date(token.expiresAt) < new Date()) return { status: 'expired', experiment };

  const routers = await readConfig('routers');
  const byId = new Map(routers.map(p => [p.id, p]));
  // A variant whose router was deleted is skipped rather than served as a 500:
  // the remaining arms are still a valid, if unbalanced, test.
  const usable = experiment.variants.filter(v => byId.has(v.routerId));
  if (usable.length === 0) return { status: 'misconfigured', experiment };

  const drawn = pickVariant({ ...experiment, variants: usable }, input);
  if (!drawn) return { status: 'misconfigured', experiment };
  const { variant, pick } = drawn;

  touchLastUsed('experiments', token.token, (experiments, at) => {
    const entry = experiments.find(e => e.id === experiment.id)?.tokens?.find(t => t.id === token.id);
    if (!entry) return false;
    entry.lastUsedAt = at;
    return true;
  });
  return { status: 'ok', experiment, token, variant, pick, router: byId.get(variant.routerId)! };
}

