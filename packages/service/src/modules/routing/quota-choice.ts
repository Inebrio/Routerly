import { quotaModelReason, type RouterConfig, type TraceEntry } from '@routerly/shared';
import { readConfig } from '../config/loader.js';
import type { CandidateModel } from './policies/types.js';

/** Why a quota model ended up first in the route (ROUT-1049). */
export type QuotaChoiceCause = 'requested' | 'tool-loop' | 'only-candidate' | 'no-alternative' | 'ranked';

export interface QuotaChoiceInput {
  router: RouterConfig;
  /** The finished route: its first model is the chosen one. */
  chosen: string | undefined;
  /** Candidates that were valid for this request. */
  candidates: CandidateModel[];
  /** Ids the client named in the request (also by upstream name, ROUT-1029). */
  namedIds: readonly string[];
  /** Model kept for the tool steps of a task, when it was. */
  pinnedModel?: string | undefined;
}

/**
 * The `router:quota-selected` trace entry: the router chose a model that draws on a quota, and why. Null when the
 * chosen model is pay-per-use. `router:quota-model` says a quota model was moved last; this one says one was picked,
 * which also happens with `quotaLastResort` off, with a named model, or when nothing else can serve the request.
 */
export async function quotaChoiceEntry(input: QuotaChoiceInput): Promise<TraceEntry | null> {
  const { router, chosen, candidates, namedIds, pinnedModel } = input;
  const model = candidates.find(c => c.model.id === chosen)?.model as (CandidateModel['model'] & { connectionId?: string }) | undefined;
  if (!model?.connectionId) return null;
  const connection = (await readConfig('connections')).find(c => c.id === model.connectionId);
  const reason = quotaModelReason(connection);
  if (reason === null) return null;
  const cause: QuotaChoiceCause = namedIds.includes(model.id) ? 'requested'
    : pinnedModel === model.id ? 'tool-loop'
      : candidates.length === 1 ? 'only-candidate'
        : router.quotaLastResort === true ? 'no-alternative'
          : 'ranked';
  return {
    panel: 'router-response',
    message: 'router:quota-selected',
    details: { model: model.id, connection: connection?.id, reason, cause },
  };
}
