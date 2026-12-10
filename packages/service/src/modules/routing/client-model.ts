import type { CandidateModel } from './policies/types.js';

/**
 * The model a client named in its request, resolved on the router's candidates (ROUT-1029).
 *
 * Clients such as Claude Code send the upstream name (`claude-sonnet-5-5`), while the router
 * registers the same model under its connection (`anthropic-oauth/claude-sonnet-5-5`).
 * The one resolver for both `model-preference` (bonus) and its `required` mode:
 *  1. a name that is exactly a candidate id (`connection/model`) is that candidate, and only it;
 *  2. otherwise the candidates whose upstream name is the requested one, or whose id ends with
 *     `/<requested>`, are the model. One connection gives one candidate. Several connections
 *     with that model give all of them: none is picked arbitrarily, the other policies choose
 *     between them, and the trace shows every resolved id.
 *
 * Returns the matching candidates, empty when the name is not a model of the router.
 * The virtual model (`routerly/ada`) is the caller's to skip: it is not a candidate of any router.
 */
export function matchClientModel<T extends CandidateModel>(requested: string | undefined, candidates: T[]): T[] {
  if (!requested) return [];
  const exact = candidates.filter(c => c.model.id === requested);
  if (exact.length > 0) return exact;
  return candidates.filter(c => c.model.upstreamModelId === requested || c.model.id.endsWith(`/${requested}`));
}
