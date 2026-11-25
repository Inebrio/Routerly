import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { RANKING_ALGORITHMS, DEFAULT_RANKING_ALGORITHM, RANKING_DECISION_MIN_CONFIDENCE, type RankingAlgorithmId, type RankingDecisionConfig } from '@routerly/shared';
import { SearchableSelect } from './SearchableSelect';
import { AdvancedSettings } from './AdvancedSettings';
import { ModelFallbackList } from './ModelFallbackList';
import DecisionEgressNotice from './DecisionEgressNotice';
import { getModels, type Model } from '../api';
import { modelOptions } from '../utils/models';

/** True when the decision-model settings differ (the hosts use it for the dirty check and the payload). */
export const rankingDecisionDiffers = (a: RankingDecisionConfig | undefined, b: RankingDecisionConfig | undefined): boolean =>
  JSON.stringify(a ?? null) !== JSON.stringify(b ?? null);

const toIds = (d: RankingDecisionConfig | undefined): string[] => (d ? [d.model, ...(d.fallbackModelIds ?? [])] : []);
const fromIds = (ids: string[], keep: RankingDecisionConfig | undefined): RankingDecisionConfig | undefined =>
  ids.length === 0 ? undefined : {
    model: ids[0]!,
    ...(ids.length > 1 ? { fallbackModelIds: ids.slice(1) } : {}),
    ...(keep?.timeoutMs !== undefined ? { timeoutMs: keep.timeoutMs } : {}),
    ...(keep?.minConfidence !== undefined ? { minConfidence: keep.minConfidence } : {}),
  };
/** Confidence as the trace shows it: a whole percentage. */
const asPercent = (v: number): number => Math.round(v * 100);

interface Props {
  value: RankingAlgorithmId | undefined;
  onChange?: (id: RankingAlgorithmId) => void;
  /** Settings of the 'decision-model' algorithm: the decision model and its reserves. */
  decision?: RankingDecisionConfig | undefined;
  onDecisionChange?: (d: RankingDecisionConfig | undefined) => void;
  /** Picks which description the field shows. Defaults to 'router'. */
  context?: 'router' | 'orchestrator';
  /** Read-only (no write permission, or value inherited from a profile). */
  readOnly?: boolean;
  /** Where the shown value comes from, when it is not the entity itself. */
  source?: 'profile';
}

/**
 * Field that picks the algorithm turning policy results into the candidate
 * ranking. One component for routers, orchestrators, passthrough and routing
 * profiles; shown above "Routing Policies". Mirrors CallConfigEditor for the
 * inherited-from-profile state (read-only + badge).
 */
export function RankingAlgorithmField({ value, onChange, decision, onDecisionChange, context = 'router', readOnly = false, source }: Props) {
  const { t } = useTranslation();
  const id = value ?? DEFAULT_RANKING_ALGORITHM;
  const descKey = context === 'orchestrator' ? 'orchestratorDescription' : 'description';
  const inherited = readOnly && source === 'profile';
  const [models, setModels] = useState<Model[]>([]);
  useEffect(() => { if (id === 'decision-model' && !readOnly) getModels().then(setModels).catch(() => setModels([])); }, [id, readOnly]);
  const decisionOptions = modelOptions(models, 'decision');
  const pick = (next: RankingAlgorithmId) => {
    onChange?.(next);
    // Choosing the algorithm pre-selects the first decision model, so the setting is valid at once.
    if (next === 'decision-model' && !decision && decisionOptions[0]) onDecisionChange?.({ model: decisionOptions[0].value });
  };
  return (
    <div className="form-group" data-testid="ranking-algorithm-field">
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 6 }}>
        <label className="form-label" style={{ margin: 0 }}>{t('common.rankingAlgorithm.title')}</label>
        {inherited && <span className="badge badge-neutral">{t('common.rankingAlgorithm.fromProfile')}</span>}
      </div>
      <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 12 }}>
        {t(inherited ? 'common.rankingAlgorithm.fromProfileHint' : 'common.rankingAlgorithm.hint')}
      </p>
      <SearchableSelect
        style={{ maxWidth: 420 }}
        ariaLabel={t('common.rankingAlgorithm.title')}
        placeholder={t('common.rankingAlgorithm.title')}
        value={id}
        disabled={readOnly}
        onChange={v => pick(v as RankingAlgorithmId)}
        options={RANKING_ALGORITHMS.map(a => ({ value: a, label: t(`common.rankingAlgorithm.options.${a}.label`) }))}
      />
      <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginTop: 10, lineHeight: 1.45 }}>
        {t(`common.rankingAlgorithm.options.${id}.${descKey}`)}
      </p>
      {id === 'decision-model' && (
        <div style={{ marginTop: 14, maxWidth: 420 }} data-testid="ranking-decision-models">
          <label className="form-label">{t('common.rankingAlgorithm.decisionModels')}</label>
          {readOnly ? (
            <>
              <p style={{ fontSize: '0.85rem', margin: 0 }}>{toIds(decision).join(' › ') || t('common.rankingAlgorithm.noDecisionModel')}</p>
              {decision && (
                <p style={{ fontSize: '0.85rem', margin: '8px 0 0' }} data-testid="ranking-min-confidence-value">
                  {t('common.rankingAlgorithm.minConfidence')}: {asPercent(decision.minConfidence ?? RANKING_DECISION_MIN_CONFIDENCE)}%
                </p>
              )}
            </>
          ) : (
            <>
              <ModelFallbackList
                ids={toIds(decision)}
                onChange={ids => onDecisionChange?.(fromIds(ids, decision))}
                options={decisionOptions}
                ariaLabel={t('common.rankingAlgorithm.decisionModels')}
                keepOne
                testId="ranking-decision-fallback"
              />
              {decisionOptions.length === 0 && <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginTop: 8 }}>{t('common.rankingAlgorithm.noDecisionModel')}</p>}
              <div style={{ marginTop: 8 }}><DecisionEgressNotice /></div>
              {decision && (
                <AdvancedSettings testId="ranking-advanced" forceOpen={decision.minConfidence !== undefined}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <label className="form-label" style={{ margin: 0 }} htmlFor="ranking-min-confidence">{t('common.rankingAlgorithm.minConfidence')}</label>
                    <input id="ranking-min-confidence" className="form-input" type="number" min={0} max={100} step={5} style={{ width: 100 }}
                      value={asPercent(decision.minConfidence ?? RANKING_DECISION_MIN_CONFIDENCE)}
                      onChange={e => {
                        // An emptied field goes back to the default threshold.
                        const v = e.target.value === '' ? NaN : Number(e.target.value);
                        const { minConfidence: _drop, ...rest } = decision;
                        onDecisionChange?.(Number.isFinite(v) ? { ...rest, minConfidence: Math.min(100, Math.max(0, v)) / 100 } : rest);
                      }} />
                    <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>%</span>
                  </div>
                  <p style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: 4 }}>
                    {t('common.rankingAlgorithm.minConfidenceHint', { value: asPercent(RANKING_DECISION_MIN_CONFIDENCE) })}
                  </p>
                </AdvancedSettings>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
