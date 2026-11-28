import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Edit2, Plug, Plus, Power, PowerOff, ShieldOff, Trash2 } from 'lucide-react';
import { getIntegrations, updateIntegration, deleteIntegration, type Integration } from '../api';
import { useAuth } from '../AuthContext';
import { useRowLink } from '../hooks/useRowLink';
import { RowAction } from '../components/RowAction';
import { EmptyState } from '../components/EmptyState';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { INTEGRATION_ICONS, destinationOf } from '../components/integrationTypes';

const NEW = '/dashboard/settings/integrations/new';
const pageOf = (i: Integration) => `/dashboard/settings/integrations/${encodeURIComponent(i.id)}`;

/** Settings › Integrations: the list. Create and edit have their own pages. Twin: MCP servers. */
export function IntegrationsPage() {
  const { t } = useTranslation();
  const { can } = useAuth();
  const rowLink = useRowLink();
  // GET /api/integrations requires settings:write.
  const allowed = can('settings:write');
  const [items, setItems] = useState<Integration[] | null>(null);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [pendingDelete, setPendingDelete] = useState<Integration | null>(null);

  useEffect(() => {
    if (!allowed) return;
    getIntegrations().then(setItems)
      .catch(e => setLoadError(e instanceof Error ? e.message : t('settings.integrations.errors.loadFailed')));
  }, [allowed]);

  const typeLabel = (i: Integration) => t(`settings.integrations.types.${i.type}.label`);
  const nameOf = (i: Integration) => `${typeLabel(i)} (${destinationOf(i)})`;
  const failed = (i: Integration, e: unknown, key: 'updateFailed' | 'deleteFailed') =>
    setError(`${nameOf(i)}: ${e instanceof Error ? e.message : t(`settings.integrations.errors.${key}`)}`);

  async function toggle(i: Integration) {
    try {
      const updated = await updateIntegration(i.id, { enabled: !i.enabled });
      setItems(prev => (prev ?? []).map(x => x.id === updated.id ? updated : x));
      setError('');
    } catch (e) { failed(i, e, 'updateFailed'); }
  }

  async function remove(i: Integration) {
    setPendingDelete(null);
    try {
      await deleteIntegration(i.id);
      setItems(prev => (prev ?? []).filter(x => x.id !== i.id));
      setError('');
    } catch (e) { failed(i, e, 'deleteFailed'); }
  }

  if (!allowed) return <div className="empty-state"><ShieldOff size={40} /><p>{t('settings.integrations.noPermission')}</p></div>;
  if (loadError) return <div className="form-error" role="alert">{loadError}</div>;
  if (items === null) return <div className="loading-center"><div className="spinner" /></div>;

  const add = <Link to={NEW} className="btn btn-primary"><Plus size={15} /> {t('settings.integrations.addButton')}</Link>;
  // /metrics serves the first Prometheus only: any further one has no effect.
  const inForce = items.find(i => i.type === 'prometheus');

  if (items.length === 0) {
    return <EmptyState icon={<Plug size={40} />} title={t('settings.integrations.empty')} description={t('settings.integrations.intro')} actions={add} />;
  }

  return (
    <div>
      <div className="toolbar">
        <p style={{ margin: 0, color: 'var(--text-secondary)', fontSize: '0.875rem', flex: 1 }}>{t('settings.integrations.intro')}</p>
        {add}
      </div>
      {error && <div className="form-error" role="alert" style={{ marginBottom: 16 }}>{error}</div>}
      <div className="table-wrap" style={{ overflowX: 'auto' }}>
        <table style={{ minWidth: 640 }}>
          <thead>
            <tr>
              <th>{t('settings.integrations.columns.type')}</th>
              <th>{t('settings.integrations.columns.destination')}</th>
              <th>{t('settings.integrations.columns.state')}</th>
              <th>{t('settings.integrations.columns.traces')}</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {items.map(i => {
              const Icon = INTEGRATION_ICONS[i.type];
              const name = nameOf(i);
              const destination = destinationOf(i);
              return (
                <tr key={i.id} {...rowLink(pageOf(i))}>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                      <Icon size={14} aria-hidden="true" /><strong style={{ color: 'var(--text-primary)' }}>{typeLabel(i)}</strong>
                    </span>
                  </td>
                  <td style={{ maxWidth: 320, overflowWrap: 'anywhere' }} title={destination}>
                    <code dir="ltr">{destination}</code>
                    {i.type === 'prometheus' && i !== inForce && <div className="badge-note">{t('settings.integrations.notInUse')}</div>}
                  </td>
                  <td><span className={`badge ${i.enabled ? 'badge-success' : 'badge-neutral'}`}>{t(`settings.integrations.state.${i.enabled ? 'enabled' : 'disabled'}`)}</span></td>
                  <td>
                    {i.type === 'otel' || i.type === 'webhook'
                      ? i.traces?.enabled
                        ? t('settings.integrations.tracesState.on', { percent: Math.round((i.traces.sampleRate ?? 1) * 100) })
                        : t('settings.integrations.tracesState.off')
                      : <span className="badge-note">{t('settings.integrations.tracesState.unavailable')}</span>}
                  </td>
                  <td className="cell-actions" onClick={e => e.stopPropagation()}>
                    <RowAction to={pageOf(i)} icon={<Edit2 size={14} />} label={t('settings.integrations.edit')} name={`${t('settings.integrations.edit')} ${name}`} />
                    <RowAction onClick={() => void toggle(i)} icon={i.enabled ? <PowerOff size={14} /> : <Power size={14} />}
                      label={t(`settings.integrations.${i.enabled ? 'disable' : 'enable'}`)} name={`${t(`settings.integrations.${i.enabled ? 'disable' : 'enable'}`)} ${name}`} />
                    <RowAction danger onClick={() => setPendingDelete(i)} icon={<Trash2 size={14} />} label={t('settings.integrations.delete')} name={`${t('settings.integrations.delete')} ${name}`} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {pendingDelete && (
        <ConfirmDialog message={t('settings.integrations.confirmDelete', { type: typeLabel(pendingDelete), destination: destinationOf(pendingDelete) })}
          confirmLabel={t('settings.integrations.delete')} onConfirm={() => void remove(pendingDelete)} onCancel={() => setPendingDelete(null)} />
      )}
    </div>
  );
}
