import type { PolicyFn } from './types.js';
import type { UsageRecord } from '@routerly/shared';
import { readUsageRecords } from '../../usage/usageStore.js';
import { decayWeightedErrorScore } from './scoring.js';
import { healthResetAtFor } from '../../resilience/health-reset.js';
import { hasTools } from '../request-content.js';

interface SeriesOptions {
  now: number;
  windowMs: number;
  halfLifeMs: number;
  pseudoCounts: number;
  circuitBreaker: number;
  consecutiveErrors: number;
  cooldownMs: number;
}

/**
 * One health series (ROUT-1128): the decay-weighted error score over the window, the consecutive-error
 * cooldown and the circuit breaker. `records` is the model's history already filtered by the caller
 * (blocked, reset, and — for the overall series of a request without tools — requestRejected).
 */
function scoreSeries(records: UsageRecord[], o: SeriesOptions) {
  const windowRecords = records.filter(r => o.now - new Date(r.timestamp).getTime() <= o.windowMs);

  // Serie di errori consecutivi ancora dentro il cooldown → esclusione.
  const tail = [...records]
    .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
    .slice(0, o.consecutiveErrors);
  const inCooldown = o.consecutiveErrors > 0 && tail.length === o.consecutiveErrors
    && tail.every(r => r.outcome === 'error' || r.outcome === 'timeout')
    && o.now - new Date(tail[0]!.timestamp).getTime() < o.cooldownMs;

  const { point, weightedErrorRate, errorScore, smoothedScore } = decayWeightedErrorScore(
    windowRecords, o.now, o.halfLifeMs, o.pseudoCounts, o.circuitBreaker,
  );
  // Breaker over the rate (not in cooldown): demoted, but ranked by its smoothed
  // score so a recovering model goes ahead of one still in cooldown.
  const tripped = windowRecords.length > 0 && weightedErrorRate >= o.circuitBreaker;

  return {
    point:             inCooldown ? 0.0 : tripped ? smoothedScore : point,
    demoted:           inCooldown || tripped,
    calls:             windowRecords.length,
    weightedErrorRate,
    errorScore,
  };
}

/**
 * Policy: health
 *
 * Valuta la salute di ogni modello candidato in base al **tasso di errore**:
 * gli errori recenti pesano più di quelli vecchi grazie a un decadimento
 * esponenziale. Sopra la soglia critica ("circuit breaker") il modello va in coda
 * (demoted) e il punto e' il punteggio smussato; in cooldown il punto e' 0.
 *
 * Per la valutazione della latenza/prestazioni usa la policy `performance`.
 *
 * Configurazione (policy.config, tutti opzionali):
 *  - windowMinutes    {number}  Durata della finestra temporale          (default: 20)
 *  - halfLifeMinutes  {number}  Emivita del decadimento esponenziale     (default: 5)
 *  - pseudoCounts     {number}  Pseudo-conteggi Bayesiani (smoothing)    (default: 2)
 *  - circuitBreaker   {number}  Soglia error rate pesato → point = 0     (default: 0.9)
 *  - consecutiveErrors {number} N errori/timeout consecutivi → in coda     (default: 3, 0 = off)
 *  - cooldownSeconds  {number}  Durata della coda dall'ultimo errore        (default: 120)
 *    Un modello in coda (demoted, ROUT-573) non viene mai escluso: resta candidato e si usa solo se gli altri falliscono.
 *    Scaduto il cooldown passa una richiesta di sonda: se fallisce, nuovo cooldown.
 *
 * I record di chiamate di routing (callType 'routing') non entrano nella salute: sono chiamate di Routerly, non del client.
 *
 * Modelli senza record recenti ottengono punto 1.0 (nessun segnale di degrado, esplorazione attiva).
 */
export const healthPolicy: PolicyFn = async ({ request, candidates, config }) => {
  const windowMinutes: number   = config?.windowMinutes   ?? 20;
  const halfLifeMinutes: number = config?.halfLifeMinutes ?? 5;
  const pseudoCounts: number    = config?.pseudoCounts    ?? 2;
  const circuitBreaker: number  = config?.circuitBreaker  ?? 0.9;

  const consecutiveErrors: number = config?.consecutiveErrors ?? 3;
  const cooldownMs: number        = (config?.cooldownSeconds ?? 120) * 1000;

  const now                    = Date.now();
  const windowMs               = windowMinutes * 60 * 1000;
  const halfLifeMs             = halfLifeMinutes * 60 * 1000;

  const recent = await readUsageRecords({ sinceMs: now - Math.max(windowMs, cooldownMs) });

  const tools = hasTools(request);

  const routing = candidates.map(c => {
    // Exclude guardrail-blocked records: the model never ran, so they must not
    // dilute the error-rate denominator (consistent with the health endpoint, #77).
    // `resilience reset` azzera anche la health (finestra e cooldown): i record precedenti al reset sono ignorati.
    const resetAt = healthResetAtFor(c.model);
    // Routing calls (scoring, call configuration, decision, embeddings) are not the model's completion health (ROUT-711 AC2).
    const all = recent.filter(r => r.modelId === c.model.id && r.outcome !== 'blocked' && r.callType !== 'routing' && new Date(r.timestamp).getTime() > resetAt);

    // Overall series. A request without tools does not see a provider's 400 on a request with tools
    // (`requestRejected`): that is a fault of the request class, not of the model (ROUT-1128).
    const overall = scoreSeries(tools ? all : all.filter(r => !r.requestRejected), { now, windowMs, halfLifeMs, pseudoCounts, circuitBreaker, consecutiveErrors, cooldownMs });

    // Class series (ROUT-1128): a request with tools is also scored on the records of requests with tools,
    // so successes without tools cannot dilute the failures of that class. No such records = no class signal.
    const classSeries = tools
      ? scoreSeries(all.filter(r => r.withTools === true), { now, windowMs, halfLifeMs, pseudoCounts, circuitBreaker, consecutiveErrors, cooldownMs })
      : null;
    const hasClassSignal = classSeries !== null && classSeries.calls > 0;

    const point = hasClassSignal ? Math.min(overall.point, classSeries.point) : overall.point;
    const demoted = overall.demoted || (hasClassSignal && classSeries.demoted);
    const cls = classSeries ?? overall;

    return {
      model:             c.model.id,
      point,
      demoted,
      recentCalls:       overall.calls,
      weightedErrorRate: overall.weightedErrorRate,
      errorScore:        overall.errorScore,
      detail: {
        requestClass:    tools ? 'tools' : 'default',
        classCalls:      cls.calls,
        classErrorRate:  cls.weightedErrorRate,
      },
    };
  });

  // Bad health (cooldown or breaker over the rate): demoted (last resort), never excluded (ROUT-985).
  const demotes = routing.filter(r => r.demoted).map(r => r.model);
  return { routing: routing.map(({ demoted: _d, ...r }) => r), ...(demotes.length > 0 ? { demotes } : {}) };
};
