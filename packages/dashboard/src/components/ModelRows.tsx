import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Trash2, Edit2, FlaskConical, Power, PowerOff } from 'lucide-react';
import { deleteModel, setModelsEnabled, testModel, type Model, type ProviderHealth } from '../api';
import { ConfirmDialog } from './ConfirmDialog';
import { modelStatus, MODEL_STATUS_BADGE } from '../utils/models';

export const HEALTH_COLOR: Record<ProviderHealth['status'], string> = {
  healthy: 'var(--success)', degraded: 'var(--warning)', unavailable: 'var(--danger)', cooldown: 'var(--text-muted)', nodata: 'var(--text-muted)',
};

interface Props {
  models: Model[];
  health: Map<string, ProviderHealth>;
  canWrite: boolean;
  /** Connection the list belongs to: the edit form returns there. Omitted for models without one. */
  connectionId?: string;
  connectionEnabled?: boolean;
  onModelsChange: (fn: (ms: Model[]) => Model[]) => void;
  onError: (message: string) => void;
}

/** Model rows of a connection (or of the orphans): every action is a visible button, edit goes to the model page. */
export function ModelRows({ models, health, canWrite, connectionId, connectionEnabled = true, onModelsChange, onError }: Props) {
  const { t } = useTranslation();
  const [tests, setTests] = useState<Record<string, 'loading' | { ok: boolean; latencyMs: number; error?: string }>>({});
  const [confirm, setConfirm] = useState<Model | null>(null);

  async function handleTest(id: string) {
    setTests(r => ({ ...r, [id]: 'loading' }));
    const result = await testModel(id);
    setTests(r => ({ ...r, [id]: result }));
  }

  async function toggleModel(m: Model) {
    onError('');
    try {
      const { models: updated } = await setModelsEnabled([m.id], m.enabled === false);
      const byId = new Map(updated.map(u => [u.id, u]));
      onModelsChange(ms => ms.map(x => byId.get(x.id) ?? x));
    } catch (e) {
      onError(e instanceof Error ? e.message : t('models.page.state.failed'));
    }
  }

  async function remove(m: Model) {
    setConfirm(null);
    onError('');
    try {
      await deleteModel(m.id);
      onModelsChange(ms => ms.filter(x => x.id !== m.id));
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    }
  }

  const editTo = (m: Model) => `/dashboard/models/${encodeURIComponent(m.id)}?from=connection${connectionId ? `&connection=${encodeURIComponent(connectionId)}` : ''}`;

  return (
    <div className="tree-models">
      {models.length === 0 && <p className="tree-empty">{t('connections.tree.noModels')}</p>}
      {models.map(m => {
        const h = health.get(m.id);
        const tr = tests[m.id];
        const st = modelStatus(m);
        const reason = st === 'unavailable' && m.unavailable ? ` (${t(`models.page.status.reason.${m.unavailable}`)})` : '';
        return (
          <div key={m.id} className="tree-model">
            {h && (
              <span className="tree-health" style={{ color: HEALTH_COLOR[h.status] }}>
                <span className="tree-health-dot" style={{ background: HEALTH_COLOR[h.status] }} />
                {t(`models.page.health.status.${h.status}`)}
              </span>
            )}
            <span className="mono tree-model-id">{m.id}</span>
            <span className={`badge ${MODEL_STATUS_BADGE[st]}`}>{t(`models.page.status.${st}`)}{reason}</span>
            {!connectionEnabled && st === 'enabled' && <span className="tree-model-info">{t('connections.list.status.disabled')}</span>}
            <span className="tree-model-info">
              {m.cost.inputPerMillion == null && m.cost.outputPerMillion == null
                ? '—'
                : t('connections.tree.price', { input: m.cost.inputPerMillion ?? '—', output: m.cost.outputPerMillion ?? '—' })}
              {m.contextWindow ? ` · ${Math.round(m.contextWindow / 1000)}k` : ''}
            </span>
            {tr === 'loading' && <span className="tree-model-info">…</span>}
            {tr && tr !== 'loading' && (
              <span className="tree-model-info" style={{ color: tr.ok ? 'var(--success)' : 'var(--danger)' }} title={tr.error}>
                {tr.ok ? `✓ ${tr.latencyMs}ms` : `✗ ${tr.error?.slice(0, 30)}`}
              </span>
            )}
            <div className="tree-actions" aria-label={m.id}>
              <button type="button" className="btn btn-sm btn-secondary" onClick={() => void handleTest(m.id)} aria-label={`${t('models.page.actions.test')} ${m.id}`}><FlaskConical size={14} /> {t('models.page.actions.test')}</button>
              {canWrite && (
                <>
                  <Link to={editTo(m)} className="btn btn-sm btn-secondary" aria-label={`${t('models.page.actions.edit')} ${m.id}`}><Edit2 size={14} /> {t('models.page.actions.edit')}</Link>
                  {!m.orphan && (
                    <button type="button" className="btn btn-sm btn-secondary" onClick={() => void toggleModel(m)} aria-label={`${m.enabled === false ? t('models.page.state.enableRow') : t('models.page.state.disableRow')} ${m.id}`}>
                      {m.enabled === false ? <Power size={14} /> : <PowerOff size={14} />} {m.enabled === false ? t('models.page.state.enableRow') : t('models.page.state.disableRow')}
                    </button>
                  )}
                  <button type="button" className="btn btn-sm btn-danger" onClick={() => setConfirm(m)} aria-label={`${t('models.page.actions.remove')} ${m.id}`}><Trash2 size={14} /> {t('models.page.actions.remove')}</button>
                </>
              )}
            </div>
          </div>
        );
      })}
      {confirm && <ConfirmDialog message={t('models.page.deleteConfirm', { id: confirm.id })} onConfirm={() => void remove(confirm)} onCancel={() => setConfirm(null)} />}
    </div>
  );
}
