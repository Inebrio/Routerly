import { Plus, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { SearchableSelect } from './SearchableSelect';
import { SortableList } from './SortableList';

interface ModelFallbackListProps {
  /** Ordered model ids: the first is the main model, the others are reserves tried in this order. */
  ids: string[];
  onChange: (ids: string[]) => void;
  /** Ids the user may pick (already filtered by capability); ids already in the list are left out of each row's options. */
  options: string[];
  ariaLabel: string;
  disabled?: boolean;
  /** Keep at least one row once there is one (routing policies do). */
  keepOne?: boolean;
  /** Test id prefix. */
  testId?: string;
  /** DOM id prefix of each row (`<prefix>-<index>`), for deep links and tests. */
  rowIdPrefix?: string;
  /** The list holds only the reserves (the main model is chosen elsewhere): no "primary" badge. */
  reservesOnly?: boolean;
}

/**
 * One product, one fallback list (ROUT-865): the main model plus reserves, ordered, used by every function that
 * asks a model (routing AI, semantic intent, call configuration, rewriting). Drag or up/down to change the order.
 */
export function ModelFallbackList({ ids, onChange, options, ariaLabel, disabled, keepOne = true, testId = 'model-fallback', rowIdPrefix, reservesOnly = false }: ModelFallbackListProps) {
  const { t } = useTranslation();
  const free = options.filter(o => !ids.includes(o)).sort((a, b) => a.localeCompare(b));
  const rows = ids.map((id, i) => ({ id, i }));
  return (
    <div data-testid={testId}>
      {!reservesOnly && <p style={{ fontSize: '0.75rem', color: 'var(--text-muted)', margin: '0 0 8px' }}>{t('common.modelFallback.hint')}</p>}
      <SortableList
        items={rows}
        getKey={r => `${r.i}:${r.id}`}
        ariaLabel={ariaLabel}
        disabled={!!disabled}
        onChange={next => onChange(next.map(r => r.id))}
        renderItem={({ id, i }) => (
          <div {...(rowIdPrefix ? { id: `${rowIdPrefix}-${i}` } : {})} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <SearchableSelect
              options={[...options.filter(o => o === id || !ids.includes(o))].sort((a, b) => a.localeCompare(b)).map(value => ({ value, label: value }))}
              value={id}
              onChange={val => onChange(ids.map((x, j) => (j === i ? val : x)))}
              placeholder={t('common.routingPolicies.selectModel')}
              disabled={!!disabled}
              style={{ flex: 1 }}
            />
            {i === 0 && !reservesOnly && <span className="badge" style={{ fontSize: '0.7rem', color: 'var(--text-muted)', flexShrink: 0 }}>{t('common.modelFallback.primary')}</span>}
          </div>
        )}
        renderActions={(_r, i) => (
          <button
            type="button"
            className="btn-icon danger"
            aria-label={t('common.modelFallback.remove')}
            title={t('common.modelFallback.remove')}
            disabled={disabled || (keepOne && ids.length === 1)}
            onClick={() => onChange(ids.filter((_x, j) => j !== i))}
          >
            <Trash2 size={14} />
          </button>
        )}
      />
      <button
        type="button"
        className="btn-secondary"
        disabled={disabled || free.length === 0}
        onClick={() => onChange([...ids, free[0]!])}
        style={{ display: 'flex', alignItems: 'center', gap: 4, marginTop: 6, width: 'fit-content', fontSize: '0.75rem' }}
      >
        <Plus size={12} /> {t('common.routingPolicies.addFallbackModel')}
      </button>
    </div>
  );
}
