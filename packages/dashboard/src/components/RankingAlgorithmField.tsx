import { useTranslation } from 'react-i18next';
import { RANKING_ALGORITHMS, DEFAULT_RANKING_ALGORITHM, type RankingAlgorithmId } from '@routerly/shared';
import { SearchableSelect } from './SearchableSelect';

interface Props {
  value: RankingAlgorithmId | undefined;
  onChange?: (id: RankingAlgorithmId) => void;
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
export function RankingAlgorithmField({ value, onChange, context = 'router', readOnly = false, source }: Props) {
  const { t } = useTranslation();
  const id = value ?? DEFAULT_RANKING_ALGORITHM;
  const descKey = context === 'orchestrator' ? 'orchestratorDescription' : 'description';
  const inherited = readOnly && source === 'profile';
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
        onChange={v => onChange?.(v as RankingAlgorithmId)}
        options={RANKING_ALGORITHMS.map(a => ({ value: a, label: t(`common.rankingAlgorithm.options.${a}.label`) }))}
      />
      <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginTop: 10, lineHeight: 1.45 }}>
        {t(`common.rankingAlgorithm.options.${id}.${descKey}`)}
      </p>
    </div>
  );
}
