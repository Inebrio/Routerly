import { Plus, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { Model } from '../api';
import { SearchableSelect } from './SearchableSelect';
import { SortableList } from './SortableList';
import { ModelListNotice } from './BlockedModelNotice';
import type { ModelsState } from '../hooks/useModelList';
import { routerModelOptions } from '../utils/models';

/** One editable rule. `id` is the service-assigned identity (absent until saved); `key` is the stable React key. */
export interface ExceptionRow {
  key: string;
  id?: string;
  match: string;
  targetModelId: string;
}

export type ExceptionRowErrors = Record<string, { match?: string; target?: string }>;

let counter = 0;
export const newExceptionRow = (targetModelId = ''): ExceptionRow => ({ key: `new-${++counter}`, match: '', targetModelId });

/** Same rules as the service (non-empty match, no duplicates, target is a real model of the router). */
export function exceptionErrors(rows: ExceptionRow[], realTargetIds: readonly string[], t: TFunction): ExceptionRowErrors {
  const out: ExceptionRowErrors = {};
  const seen = new Set<string>();
  for (const r of rows) {
    const m = r.match.trim();
    if (!m) out[r.key] = { ...out[r.key], match: t('routers.routing.exceptions.errors.matchRequired') };
    else if (seen.has(m)) out[r.key] = { ...out[r.key], match: t('routers.routing.exceptions.errors.duplicateMatch', { match: m }) };
    seen.add(m);
    if (!realTargetIds.includes(r.targetModelId)) out[r.key] = { ...out[r.key], target: t(r.targetModelId ? 'routers.routing.exceptions.errors.targetStale' : 'routers.routing.exceptions.errors.targetRequired') };
  }
  return out;
}

interface Props {
  rows: ExceptionRow[];
  onChange: (rows: ExceptionRow[]) => void;
  /** The whole model list (`useModelList`). */
  models: Model[] | undefined;
  modelsState: ModelsState;
  /** The router's own real models (sentinel excluded): the only valid targets. */
  realTargetIds: string[];
  errors: ExceptionRowErrors;
  readOnly: boolean;
}

export function PassthroughExceptionsCard({ rows, onChange, models, modelsState, realTargetIds, errors, readOnly }: Props) {
  const { t } = useTranslation();
  const noModels = realTargetIds.length === 0;
  // An exception diverts a chat request: chat targets of the router only, blocked ones included (visible with the reason, not selectable).
  const offered = routerModelOptions(models, realTargetIds, 'chat');
  const update = (key: string, patch: Partial<ExceptionRow>) => onChange(rows.map(r => (r.key === key ? { ...r, ...patch } : r)));

  return (
    <div className="form-group">
      <label className="form-label">{t('routers.routing.exceptions.title')}</label>
      <p className="field-hint" style={{ marginBottom: 16 }}>{t('routers.routing.exceptions.description')}</p>
      {readOnly && <p className="field-hint">{t('routers.routing.exceptions.readOnly')}</p>}

      {rows.length === 0 ? (
        <div className="empty-state" style={{ padding: 24, fontSize: '0.9rem' }}>
          {noModels ? t('routers.routing.exceptions.noRealModels') : t('routers.routing.exceptions.empty')}
        </div>
      ) : (
        <SortableList
          items={rows}
          getKey={r => r.key}
          onChange={onChange}
          disabled={readOnly}
          ariaLabel={t('routers.routing.exceptions.title')}
          renderItem={(r, idx) => {
            const e = errors[r.key] ?? {};
            const isPattern = r.match.includes('*');
            const matchId = `exc-match-${r.key}`;
            return (
              <>
                <div className="sortable-rank">
                  {t('routers.routing.exceptions.rank', { n: idx + 1, total: rows.length })}
                  {r.match.trim() && <> · {t(isPattern ? 'routers.routing.exceptions.kindPattern' : 'routers.routing.exceptions.kindExact')}</>}
                </div>
                <div className="exception-fields">
                  <div>
                    <label className="form-label" htmlFor={matchId}>{t('routers.routing.exceptions.match')}</label>
                    <input
                      id={matchId}
                      className={`form-input mono${e.match ? ' invalid' : ''}`}
                      value={r.match}
                      onChange={ev => update(r.key, { match: ev.target.value })}
                      placeholder={t('routers.routing.exceptions.matchPlaceholder')}
                      maxLength={200}
                      aria-invalid={!!e.match}
                      aria-describedby={`${matchId}-msg`}
                    />
                    <div id={`${matchId}-msg`} className={e.match ? 'field-error' : 'field-hint'} role={e.match ? 'alert' : undefined}>
                      {e.match ?? t('routers.routing.exceptions.matchHelp')}
                    </div>
                  </div>
                  <div>
                    <label className="form-label">{t('routers.routing.exceptions.target')}</label>
                    <SearchableSelect
                      ariaLabel={t('routers.routing.exceptions.target')}
                      value={r.targetModelId}
                      onChange={v => update(r.key, { targetModelId: v })}
                      placeholder={t('routers.routing.targetModels.selectModel')}
                      options={routerModelOptions(models, realTargetIds, 'chat', [r.targetModelId])}
                      disabled={readOnly}
                    />
                    {e.target && <div className="field-error" role="alert">{e.target}</div>}
                  </div>
                </div>
              </>
            );
          }}
          renderActions={r => (
            <button type="button" className="btn-icon danger" disabled={readOnly}
              onClick={() => onChange(rows.filter(x => x.key !== r.key))}
              title={t('routers.routing.exceptions.remove')} aria-label={t('routers.routing.exceptions.remove')}>
              <Trash2 size={16} />
            </button>
          )}
        />
      )}

      {noModels && rows.length > 0 && <p className="field-hint">{t('routers.routing.exceptions.noRealModels')}</p>}
      {!noModels && <ModelListNotice state={modelsState} empty={offered.every(o => o.blocked)} />}
      <button type="button" className="add-dashed" disabled={readOnly || noModels}
        // A new rule starts on the first target that is really selectable, never on a blocked one.
        onClick={() => onChange([...rows, newExceptionRow(offered.find(o => !o.blocked)?.value ?? '')])}>
        <Plus size={16} /> {t('routers.routing.exceptions.add')}
      </button>
    </div>
  );
}
