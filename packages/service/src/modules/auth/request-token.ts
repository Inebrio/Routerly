import type { ExperimentPickReason, RouterToken } from '@routerly/shared';

/**
 * The token a request authenticated with. For a call made with an experiment's own
 * token, `experiment` names the experiment, the variant it drew and why (`pick`). The object is a
 * per-request copy built in `auth.ts`: it is never stored, so `experiments.json` and
 * `routers.json` never carry the attribution.
 */
export interface RequestToken extends RouterToken {
  experiment?: { id: string; variantId: string; pick?: ExperimentPickReason };
}
