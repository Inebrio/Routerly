import type { PolicyFn } from './types.js';
import { matchClientModel } from '../client-model.js';

const VIRTUAL_MODEL = 'routerly/ada';

/**
 * Policy: model-preference
 *
 * Quando il client richiede un modello specifico (non routerly/ada), assegna
 * un bonus al modello richiesto e 0.0 agli altri.
 * Quando il modello richiesto è routerly/ada (o assente), tutti i candidati
 * ricevono 0.5 → la policy astiene automaticamente per il meccanismo del router.
 *
 * Configurazione (policy.config, tutti opzionali):
 *  - bonus    {number}   Punteggio assegnato al modello richiesto  (default: 1.0)
 *  - required {boolean}  Usa solo il modello richiesto (default: false). Applicato prima delle
 *                        policy da `scoreCandidates` (routing/router.ts): qui non gira mai.
 */
export const modelPreferencePolicy: PolicyFn = async ({ request, candidates, config }) => {
  const bonus: number = config?.bonus ?? 1.0;
  const requestedModel = request.model;

  // No preference expressed: abstain
  if (!requestedModel || requestedModel === VIRTUAL_MODEL) {
    return {
      routing: candidates.map(c => ({ model: c.model.id, point: 0.5 })),
    };
  }

  // The name the client sent may be the upstream name (`claude-sonnet-5-5`) of a candidate id
  // (`anthropic-oauth/claude-sonnet-5-5`): one resolver for this policy and for `required` (ROUT-1029).
  const wanted = new Set(matchClientModel(requestedModel, candidates).map(c => c.model.id));
  return {
    routing: candidates.map(c => ({
      model: c.model.id,
      point: wanted.has(c.model.id) ? bonus : 0.0,
      requested: wanted.has(c.model.id),
    })),
  };
};
