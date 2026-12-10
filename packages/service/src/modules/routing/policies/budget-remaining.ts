import type { PolicyFn } from './types.js';
import { getLimitUsageSnapshot } from '../../budget/budget.js';
import { readConfig } from '../../config/loader.js';

/**
 * Policy: budget-remaining
 *
 * Preferisce i modelli con più headroom di budget rimanente, aiutando a
 * distribuire il consumo prima che i limiti siano raggiunti.
 *
 * Funzionamento:
 *  1. Per ogni candidato ottiene lo snapshot corrente dei limiti configurati
 *     (globali, per-progetto, per-token) tramite getLimitUsageSnapshot.
 *  2. Calcola il rapporto di headroom per ogni limite attivo:
 *       headroom = (value - current) / value
 *  3. Prende il minimo headroom tra tutti i limiti del modello (il collo di bottiglia).
 *  4. Usa il valore di headroom direttamente come punteggio (0–1).
 *
 * Casi speciali:
 *  - Nessun limite configurato     → headroom = 1.0 (capacità illimitata)
 *  - Limite già superato           → headroom = 0.0 (già escluso dal pre-filtro,
 *                                    ma incluso per completezza)
 */
/**
 * Optional config (scores only, never excludes):
 *  - nearLimit: used share (0–1) from which a model counts as "near its limit"
 *  - penalty:   share (0–1) taken off the score of a model near its limit
 * Both unset = plain headroom score (previous behaviour).
 */
export function nearLimitScore(headroom: number, config?: { nearLimit?: unknown; penalty?: unknown }): number {
  const near = typeof config?.nearLimit === 'number' ? config.nearLimit : undefined;
  const pen  = typeof config?.penalty === 'number' ? Math.max(0, Math.min(1, config.penalty)) : 0;
  const base = Math.max(0, Math.min(1, headroom));
  return near !== undefined && 1 - base >= near ? base * (1 - pen) : base;
}

/** Share of a limit still free, 0-1. A `value` of 0 (a balance under its floor) is no headroom, never NaN. */
const headroomOf = (s: { value: number; current: number }) => (s.value > 0 ? Math.max(0, (s.value - s.current) / s.value) : 0);

export const budgetRemainingPolicy: PolicyFn = async ({ candidates, config, token, routerId }) => {
  const allRouters = await readConfig('routers');

  // Usa il routerId dell'input per trovare il progetto corrente
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
  const router = (allRouters as any[]).find((p: any) => p.id === routerId);

  const headrooms = await Promise.all(
    candidates.map(async c => {
      if (!router) {
        return { modelId: c.model.id, minHeadroom: 1.0, snapshotCount: 0 };
      }

      const snapshots = await getLimitUsageSnapshot(c.model, router, token);

      if (snapshots.length === 0) {
        return { modelId: c.model.id, minHeadroom: 1.0, snapshotCount: 0 };
      }

      // Headroom mínimo tra tutti i limiti attivi (collo di bottiglia)
      const minHeadroom = snapshots.reduce((min, s) => {
        return Math.min(min, headroomOf(s));
      }, 1.0);

      // Origin of the quota value behind the bottleneck, for the trace (ROUT-570).
      const tight = snapshots.reduce((a, b) => (headroomOf(b) < headroomOf(a) ? b : a));
      return {
        modelId: c.model.id, minHeadroom, snapshotCount: snapshots.length,
        ...(tight.quotaSource ? { quota_source: tight.quotaSource } : {}),
        ...(tight.stale ? { stale: true } : {}),
      };
    }),
  );

  // ── Punteggio diretto dall'headroom ───────────────────────────────────────
  // L'headroom è già un valore 0–1 con semantica chiara:
  //   1.0 = budget intatto, 0.0 = budget esaurito.
  // Usarlo direttamente preserva l'informazione assoluta (un modello al 70%
  // di budget rimane 0.7, non diventa 0.0 perché un altro ha il 90%).

  const routing = headrooms.map(({ modelId, minHeadroom: mh, snapshotCount, ...q }) => ({
    model:          modelId,
    point:          nearLimitScore(mh, config),
    minHeadroom:    +mh.toFixed(4),
    snapshotCount,
    // The trace copies `detail` (ROUT-572): quota_source/stale reach Usage, not just the policy output.
    ...('quota_source' in q ? { detail: { quota_source: q.quota_source, ...('stale' in q ? { stale: q.stale } : {}) } } : {}),
  }));

  return { routing };
};
