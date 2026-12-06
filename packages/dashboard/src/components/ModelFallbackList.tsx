import { Plus, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { SearchableSelect, type SelectOption } from './SearchableSelect';
import { SortableList } from './SortableList';
import { ModelListNotice } from './BlockedModelNotice';
import type { ModelsState } from '../hooks/useModelList';

interface ModelFallbackListProps {
  /** Ordered model ids: the first is the main model, the others are reserves tried in this order. */
  ids: string[];
  onChange: (ids: string[]) => void;
  /** Ids the user may pick (already filtered by capability); ids already in the list are left out of each row's options. */
  options: SelectOption[];
  ariaLabel: string;
  disabled?: boolean;
  /** Keep at least one row once there is one (routing policies do). */
  keepOne?: boolean;
  /** Test id prefix. */
  testId?: string;
  /** DOM id prefix of each row (`<prefix>-<index>`), for deep links and tests. */
  rowIdPrefix?: string;
  /** The list holds only the reserves (the main model is chosen elsewhere): no "primary" badge, reserves numbered from 1. */
  reservesOnly?: boolean;
  /** State of the model list the options come from. */
  modelsState?: ModelsState;
  /** Ids chosen elsewhere (the main model, when the list holds the reserves): not offered. */
  taken?: string[];
  /** Replaces the default hint (the AI routing policy also falls back on an unusable answer). */
  hint?: string;
}

/**
 * One product, one fallback list (ROUT-865): the main model plus reserves, ordered, used by every function that
 * asks a model (routing AI, semantic intent, call configuration, rewriting). Drag or up/down to change the order.
 */
export function ModelFallbackList({ ids, onChange, options, ariaLabel, disabled, keepOne = true, testId = 'model-fallback', rowIdPrefix, reservesOnly = false, modelsState = 'loaded', taken = [], hint }: ModelFallbackListProps) {
  const { t } = useTranslation();
  const byLabel = (a: SelectOption, b: SelectOption) => a.label.localeCompare(b.label);
  const free = options.filter(o => !o.blocked && !ids.includes(o.value) && !taken.includes(o.value)).sort(byLabel);
  const rows = ids.map((id, i) => ({ id, i }));
  return (
    <div className="model-fallback" data-testid={testId}>
      {!reservesOnly && <p style={{ fontSize: '0.75rem', color: 'var(--text-muted)', margin: '0 0 8px' }}>{hint ?? t('common.modelFallback.hint')}</p>}
      <SortableList
        items={rows}
        getKey={r => `${r.i}:${r.id}`}
        ariaLabel={ariaLabel}
        compact
        disabled={!!disabled}
        onChange={next => onChange(next.map(r => r.id))}
        renderItem={({ id, i }) => (
          <div {...(rowIdPrefix ? { id: `${rowIdPrefix}-${i}` } : {})} className="model-fallback-row">
            <SearchableSelect
              options={options.filter(o => o.value === id || (!o.blocked && !ids.includes(o.value) && !taken.includes(o.value))).sort(byLabel)}
              value={id}
              onChange={val => onChange(ids.map((x, j) => (j === i ? val : x)))}
              placeholder={t('common.routingPolicies.selectModel')}
              ariaLabel={`${ariaLabel} ${i + 1}`}
              disabled={!!disabled}
              style={{ flex: 1, minWidth: 0 }}
            />
            {/* Fixed slot on every row, so the selectors line up whether or not the badge is there. */}
            <span className="model-fallback-badge"><span className="badge" style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>{i === 0 && !reservesOnly ? t('common.modelFallback.primary') : t('common.modelFallback.reserveLabel', { n: reservesOnly ? i + 1 : i })}</span></span>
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
      <button type="button" className="add-dashed" disabled={disabled || modelsState !== 'loaded' || free.length === 0} onClick={() => onChange([...ids, free[0]!.value])}>
        <Plus size={16} /> {t('common.routingPolicies.addFallbackModel')}
      </button>
      <ModelListNotice state={modelsState} empty={options.every(o => o.blocked)} />
    </div>
  );
}
