import { useTranslation } from 'react-i18next';
import type { CacheQuotaMetrics, CacheQuotaSummary, SavingsSummary } from '@routerly/shared';
import { StatCard, compactTokens } from './savings';

export interface CacheQuotaSectionProps {
  /** `cacheQuota` of GET /api/usage: the one definition of these measures, read here, never computed. */
  summary: CacheQuotaSummary;
  /** Cache savings of the same window (the hit rate card names them); absent = the card shows the tokens only. */
  savings?: SavingsSummary;
  /** `summary.cachedInputTokens` of the same window: every token read from the cache, priced or not (the saving covers priced calls only); null = not measured, absent = older server (the saving tokens are shown). */
  cachedInputTokens?: number | null | undefined;
  /** Every router of the filtered window forwards answers unread: nothing is measured, so nothing is shown as a value. */
  passthrough?: boolean;
  /** The one router in view: its own share of the connection quota is read from `byRouter` (the total has none). */
  routerId?: string;
}

const pct = (n: number) => `${(n * 100).toFixed(1)}%`;

/**
 * Cache and quota measures (ROUT-1259, ROUT-1136): the cards of the window and one row per model, the same
 * figures on the router dashboard and on Usage. A missing measure is shown as n/a with its reason, never as 0.
 */
export function CacheQuotaSection({ summary, savings, cachedInputTokens, passthrough = false, routerId }: CacheQuotaSectionProps) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const na = t('cacheQuota.noValue');
  const num = (n: number | null) => (n == null ? na : n.toLocaleString(lang, { maximumFractionDigits: 2 }));
  const total = (routerId && summary.byRouter[routerId]) || summary.total;
  const models = Object.entries(summary.byModel).sort((a, b) => b[1].requests - a[1].requests || a[0].localeCompare(b[0]));
  const peakHour = new Intl.DateTimeFormat(lang, { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' });
  // Calls the quota figures leave out: a missing weight, unknown tokens or a model that no longer exists.
  const excluded = total.unweightedCalls + total.unknownTokenCalls + total.unclassifiedCalls;

  return (
    <section data-testid="cache-quota" style={{ marginBottom: 24 }}>
      <h3 className="section-title">{t('cacheQuota.title')}</h3>
      <p className="field-hint" style={{ margin: '0 0 12px' }}>{t('cacheQuota.hint')}</p>
      {passthrough ? (
        <p className="empty-state-note">{t('cacheQuota.passthrough')}</p>
      ) : (
        <>
          <div className="stats-grid" style={{ marginBottom: 16 }} data-testid="cache-quota-cards">
            <StatCard testId="cache-quota-hit-rate" label={t('cacheQuota.hitRate')}
              value={total.hitRate == null ? na : pct(total.hitRate)}
              sub={total.hitRate == null ? t('cacheQuota.noCacheData') : savings
                ? t('cacheQuota.hitRateSaved', { tokens: num(cachedInputTokens === undefined ? savings.cache.inputTokens : cachedInputTokens), saved: savings.cache.cost == null ? '—' : `$${savings.cache.cost.toFixed(4)}` })
                : t('cacheQuota.hitRateTokens')} />
            <StatCard label={t('cacheQuota.cacheWrites')}
              value={total.cacheWriteTokensPerMessage == null ? na : compactTokens(total.cacheWriteTokensPerMessage)}
              sub={t('cacheQuota.cacheWritesSub')} />
            <StatCard label={t('cacheQuota.switches')} value={num(total.modelSwitchesPerTask)} sub={t('cacheQuota.switchesSub')} />
            <StatCard label={t('cacheQuota.routing')} value={num(total.routingCallsPerRequest)} sub={t('cacheQuota.routingSub')} />
            {total.quotaCalls > 0 && (
              <StatCard testId="cache-quota-hour" label={t('cacheQuota.quotaHour')}
                value={total.quotaTokensLastHour == null ? na : compactTokens(total.quotaTokensLastHour)}
                sub={total.quotaTokensPeakHour
                  ? t('cacheQuota.peakHour', { tokens: num(total.quotaTokensPeakHour.tokens), hour: peakHour.format(new Date(total.quotaTokensPeakHour.hour)) })
                  : t('cacheQuota.noPeakHour')}
                {...(total.quotaShare != null ? { sub2: t('cacheQuota.share', { share: pct(total.quotaShare) }) } : {})}
                {...(excluded > 0 ? { detail: t('cacheQuota.excluded', { count: excluded }) } : {})} />
            )}
          </div>
          {total.quotaCalls === 0 && <p className="field-hint" style={{ margin: '0 0 16px' }}>{t('cacheQuota.noQuota')}</p>}
          {models.length > 0 && (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>{t('cacheQuota.table.model')}</th>
                    <th style={{ textAlign: 'right' }}>{t('cacheQuota.table.hitRate')}</th>
                    <th style={{ textAlign: 'right' }}>{t('cacheQuota.table.cacheWrites')}</th>
                    <th style={{ textAlign: 'right' }}>{t('cacheQuota.table.switches')}</th>
                    <th style={{ textAlign: 'right' }}>{t('cacheQuota.table.routing')}</th>
                    <th style={{ textAlign: 'right' }}>{t('cacheQuota.table.quotaHour')}</th>
                  </tr>
                </thead>
                <tbody>
                  {models.map(([modelId, m]) => <ModelRow key={modelId} modelId={modelId} m={m} num={num} na={na} />)}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  );
}

function ModelRow({ modelId, m, num, na }: { modelId: string; m: CacheQuotaMetrics; num: (n: number | null) => string; na: string }) {
  return (
    <tr>
      <td><span className="mono">{modelId}</span></td>
      <td style={{ textAlign: 'right' }}>{m.hitRate == null ? na : pct(m.hitRate)}</td>
      <td style={{ textAlign: 'right' }}>{m.cacheWriteTokensPerMessage == null ? na : compactTokens(m.cacheWriteTokensPerMessage)}</td>
      <td style={{ textAlign: 'right' }}>{num(m.modelSwitchesPerTask)}</td>
      <td style={{ textAlign: 'right' }}>{num(m.routingCallsPerRequest)}</td>
      <td style={{ textAlign: 'right' }}>{m.quotaTokensLastHour == null ? na : compactTokens(m.quotaTokensLastHour)}</td>
    </tr>
  );
}
