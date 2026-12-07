/**
 * `inertia` in `always` mode (ROUT-1214): the conversation keeps the model that served it, as a constraint the router applies after the
 * filters (privacy, resilience, limits) and before the policies that ask a model. This module decides whether the model can be held;
 * `scoreCandidates` and `routeRequest` (router.ts) apply the decision.
 */
import type { PinReleaseReason } from '@routerly/shared';
import type { CandidateModel } from './policies/types.js';
import type { ConversationTurn } from './conversationCache.js';

export type AffinityStart =
  /** No model to hold: the turn is scored as usual. */
  | { state: 'not_applied'; reason: 'no_identity' | 'no_state' }
  | { state: 'released'; held: string; reason: PinReleaseReason }
  | { state: 'holding'; held: string };

export interface AffinityInput {
  turn: ConversationTurn | undefined;
  /** Candidates that passed privacy, resilience and limits. */
  valid: CandidateModel[];
  /** Ids the pre-filters removed, by filter: what says why a held model is gone. */
  limited: ReadonlySet<string>;
  privacy: ReadonlySet<string>;
  resilience: ReadonlySet<string>;
  /** `model-preference` is on and the client named models (ids resolved by the same resolver): another choice by the client releases the hold. */
  clientChoice?: readonly string[];
}

export function startAffinity(i: AffinityInput): AffinityStart {
  if (!i.turn) return { state: 'not_applied', reason: 'no_identity' };
  const held = i.turn.last?.model;
  if (!held) return { state: 'not_applied', reason: 'no_state' };
  const found = i.valid.find(c => c.model.id === held);
  if (!found) {
    const reason: PinReleaseReason = i.limited.has(held) ? 'limit' : i.privacy.has(held) ? 'privacy' : i.resilience.has(held) ? 'resilience' : 'model_unavailable';
    return { state: 'released', held, reason };
  }
  if (found.resilienceDemoted) return { state: 'released', held, reason: 'resilience' };
  if (i.clientChoice && i.clientChoice.length > 0 && !i.clientChoice.includes(held)) return { state: 'released', held, reason: 'client_model' };
  return { state: 'holding', held };
}
