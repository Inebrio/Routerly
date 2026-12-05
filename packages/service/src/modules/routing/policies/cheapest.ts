import type { PolicyFn } from './types.js';
import { averagePricePerMillion } from '../../../lib/cost.js';

/**
 * Policy: cheapest
 *
 * Assegna un punteggio di efficienza di costo proporzionale: il modello più
 * economico ottiene 1.0 e gli altri ricevono il rapporto (minCost / theirCost).
 *
 * Questo evita il problema della normalizzazione min-max che assegnava 0.0
 * al modello più costoso, rendendo impossibile per le altre policy compensare.
 * Con il rapporto proporzionale un modello 2x più caro ottiene 0.5, uno 10x
 * più caro ottiene 0.1 — il segnale è graduale, non binario.
 *
 * Costo medio = (inputPerMillion + outputPerMillion) / 2 (`averagePricePerMillion`, lib/cost.ts).
 *
 * Stato onesto (ARCHITECTURE principio 5, ROUT-510): un prezzo dichiarato 0 è un
 * modello gratuito (1.0, mai escluso); un prezzo ASSENTE o non numerico (input o
 * output mancante, NaN, negativo) è SCONOSCIUTO, non zero: non entra nel calcolo
 * del minimo, riceve il punteggio neutro 0.5 (lo stesso che il router usa per un
 * punteggio non valido) e la voce di trace porta `priceUnknown: true`.
 * Limite noto: un modello registrato con prezzo 0 perché il prezzo non è
 * pubblicato (alias virtuali, decision) resta indistinguibile da uno gratuito
 * finché lo schema non ammette un costo opzionale (QUALITY-DEBT).
 */
const NEUTRAL = 0.5;

export const cheapestPolicy: PolicyFn = async ({ candidates }) => {
  const costs = candidates.map(c => ({ id: c.model.id, avgCost: averagePricePerMillion(c.model.cost) }));

  // Reference minimo solo tra modelli a pagamento (costo > 0): con il minimo
  // globale un modello gratuito (es. Ollama) darebbe min === 0 → 0 a tutti.
  const priced = costs.flatMap(c => (c.avgCost === null ? [] : [c.avgCost]));
  const hasFreeModel = priced.some(v => v === 0);
  const paidCosts = priced.filter(v => v > 0);
  const minPaid   = paidCosts.length > 0 ? Math.min(...paidCosts) : 0;

  // Quando esistono modelli gratuiti, i modelli a pagamento vengono scalati
  // al massimo a 0.5: il modello gratuito supera sempre i modelli a pagamento
  // con un gap visibile e proporzionale (cheapest paid = 0.5, 2x più caro = 0.25...).
  const paidCeiling = hasFreeModel ? 0.5 : 1.0;

  const routing = costs.map(({ id, avgCost }) => {
    if (avgCost === null) return { model: id, point: NEUTRAL, priceUnknown: true };
    return {
      model: id,
      point: avgCost === 0 ? 1.0 : paidCeiling * (minPaid / avgCost),
      avgCostPerMillion: avgCost,
    };
  });

  return { routing };
};
