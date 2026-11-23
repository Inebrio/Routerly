import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Plus, Trash2, Edit2, Boxes, Plug, ShieldOff, Search, X, Power, PowerOff, Telescope } from 'lucide-react';
import {
  getConnections, deleteConnection, updateConnection, getModels, getProviderHealth,
  type Connection, type Model, type ProviderHealth,
} from '../api';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { ModelTable, type StatusFilter } from '../components/ModelTable';
import { HEALTH_COLOR } from '../utils/models';
import { useAuth } from '../AuthContext';
import { useProviderLabels } from '../hooks/useProviderLabels';

// Worst first: a connection shows the most severe health among its models.
const HEALTH_SEVERITY: ProviderHealth['status'][] = ['unavailable', 'degraded', 'cooldown', 'healthy', 'nodata'];

/** List of connections: one row each, opening the connection page (`/connections/:id`). Actions are visible buttons. */
export function ConnectionsPage() {
  const { t } = useTranslation();
  const { can } = useAuth();
  const providerLabel = useProviderLabels();
  const canRead = can('connections:read');
  const canManage = can('connections:manage');
  const canReadModels = can('model:read');
  const canWriteModels = can('model:write');
  const canReadHealth = can('report:read');

  const [connections, setConnections] = useState<Connection[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [models, setModels] = useState<Model[]>([]);
  const [health, setHealth] = useState<Map<string, ProviderHealth>>(new Map());
  const [search, setSearch] = useState('');
  const [confirmDelete, setConfirmDelete] = useState<Connection | null>(null);
  const [orphanStatus, setOrphanStatus] = useState<StatusFilter | ''>('');
  const [confirmDisable, setConfirmDisable] = useState<Connection | null>(null);

  useEffect(() => { if (canRead) void load(); else setLoading(false); }, [canRead]);

  async function load() {
    setLoading(true);
    setError('');
    try {
      setConnections(await getConnections());
      // Models and health only enrich the list: a failure here must not hide the connections.
      const enrichFailed = () => setError(t('connections.tree.loadFailed'));
      if (canReadModels) getModels().then(setModels).catch(enrichFailed);
      if (canReadModels && canReadHealth) {
        getProviderHealth().then(({ providers }) => setHealth(new Map(providers.map(p => [p.modelId, p])))).catch(enrichFailed);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : t('connections.list.errors.loadFailed'));
    } finally {
      setLoading(false);
    }
  }

  async function handleDelete(conn: Connection) {
    setConfirmDelete(null);
    setError('');
    try {
      await deleteConnection(conn.id);
      setConnections(cs => cs.filter(c => c.id !== conn.id));
    } catch (e) {
      setError(e instanceof Error ? e.message : t('connections.list.errors.deleteFailed'));
    }
  }

  async function handleToggle(conn: Connection) {
    setConfirmDisable(null);
    setError('');
    try {
      const updated = await updateConnection(conn.id, { enabled: !conn.enabled });
      setConnections(cs => cs.map(c => (c.id === conn.id ? { ...c, enabled: updated.enabled } : c)));
    } catch (e) {
      setError(e instanceof Error ? e.message : t('connections.form.errors.updateFailed'));
    }
  }

  const knownIds = new Set(connections.map(c => c.id));
  const modelsOf = (connId: string) => models.filter(m => m.connectionId === connId);
  const orphans = models.filter(m => !m.connectionId || !knownIds.has(m.connectionId));

  const q = search.trim().toLowerCase();
  const visibleConnections = q
    ? connections.filter(c =>
        [c.label, providerLabel(c.providerId), c.providerName, c.endpoint].some(v => v?.toLowerCase().includes(q))
        || (canReadModels && modelsOf(c.id).some(m => m.id.toLowerCase().includes(q))))
    : connections;
  const visibleOrphans = q ? orphans.filter(m => m.id.toLowerCase().includes(q)) : orphans;

  /** Worst health among the models of a connection; nothing when no model reports health. */
  function connectionHealth(connId: string): ProviderHealth['status'] | null {
    const found = modelsOf(connId).map(m => health.get(m.id)?.status).filter((x): x is ProviderHealth['status'] => !!x);
    return HEALTH_SEVERITY.find(s => found.includes(s)) ?? null;
  }

  /** Total, new and unavailable models of a connection, shown next to its name. */
  function renderCount(connId: string) {
    const own = modelsOf(connId);
    const fresh = own.filter(m => m.isNew).length;
    const unavailable = own.filter(m => m.unavailable).length;
    const h = connectionHealth(connId);
    return (
      <span className="tree-count">
        {t('connections.tree.modelCount', { count: own.length })}
        {h && <span style={{ color: HEALTH_COLOR[h] }}> · <span className="tree-health-dot" style={{ background: HEALTH_COLOR[h] }} /> {t(`models.page.health.status.${h}`)}</span>}
        {fresh > 0 && <span style={{ color: 'var(--primary)' }}> · {t('connections.list.counts.new', { count: fresh })}</span>}
        {unavailable > 0 && <span style={{ color: 'var(--danger)' }}> · {t('connections.list.counts.unavailable', { count: unavailable })}</span>}
      </span>
    );
  }

  if (!canRead) {
    return (
      <>
        <div className="page-header">
          <h1>{t('connections.list.title')}</h1>
          <p>{t('connections.list.subtitle')}</p>
        </div>
        <div className="page-body">
          <div className="empty-state"><ShieldOff size={40} /><p>{t('connections.list.noPermission')}</p></div>
        </div>
      </>
    );
  }

  return (
    <>
      <div className="page-header">
        <h1>{t('connections.list.title')}</h1>
        <p>{t('connections.list.subtitle')}</p>
      </div>
      <div className="page-body">
        {error && (
          // Scrolled into view: with a long list the banner sits above the fold and the failed removal looked silent.
          <div className="form-error" role="alert" style={{ marginBottom: 20 }} ref={el => el?.scrollIntoView?.({ block: 'center' })}>{error}</div>
        )}

        {loading ? (
          <div className="loading-center"><div className="spinner" /></div>
        ) : (
          <>
            <div className="toolbar">
              <span className="toolbar-title">{t('connections.list.count', { count: connections.length })}</span>
              <div className="toolbar-actions">
                <div style={{ position: 'relative' }}>
                  <Search size={14} style={{ position: 'absolute', insetInlineStart: 9, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)', pointerEvents: 'none' }} />
                  <input
                    type="search"
                    value={search}
                    onChange={e => setSearch(e.target.value)}
                    placeholder={t('connections.tree.search')}
                    aria-label={t('connections.tree.search')}
                    style={{ paddingInlineStart: 28, paddingInlineEnd: search ? 28 : 10, height: 32, fontSize: '0.85rem', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--text)', width: '100%', maxWidth: 280, minWidth: 0 }}
                  />
                  {search && (
                    <button className="btn-icon" onClick={() => setSearch('')} aria-label={t('connections.tree.searchClear')} style={{ position: 'absolute', insetInlineEnd: 2, top: '50%', transform: 'translateY(-50%)' }}>
                      <X size={13} />
                    </button>
                  )}
                </div>
                {canManage && (
                  <Link to="/dashboard/connections/new" className="btn btn-primary"><Plus size={16} /> {t('connections.list.addConnection')}</Link>
                )}
              </div>
            </div>

            {connections.length === 0 ? (
              <div className="empty-state"><Plug size={40} /><p>{t('connections.list.empty')}</p></div>
            ) : visibleConnections.length === 0 && visibleOrphans.length === 0 ? (
              <div className="empty-state"><Search size={40} /><p>{t('connections.tree.noMatch')}</p></div>
            ) : (
              <ul className="tree">
                {visibleConnections.map(conn => (
                  <li key={conn.id} className="tree-node">
                    <div className="tree-row">
                      <div className="tree-main">
                        <span className="tree-title">
                          <Link to={`/dashboard/connections/${encodeURIComponent(conn.id)}`} className="tree-label">{conn.label}</Link>
                          {canReadModels && renderCount(conn.id)}
                        </span>
                      </div>
                      <div className="tree-meta">
                        <span>
                          <span className={`badge badge-${conn.providerId}`}>{providerLabel(conn.providerId)}</span>
                          {/* A custom connection is only telling once it says what it points at (T205) */}
                          {conn.providerName && (
                            <span style={{ marginInlineStart: 6, fontSize: '0.75rem', color: 'var(--text-muted)' }}>{conn.providerName}</span>
                          )}
                        </span>
                        <span className="mono tree-endpoint">{conn.endpoint || '—'}</span>
                        <span style={{ color: conn.enabled ? 'var(--success)' : 'var(--text-muted)' }}>
                          {conn.enabled ? t('connections.list.status.enabled') : t('connections.list.status.disabled')}
                        </span>
                      </div>
                      <div className="tree-actions">
                        <Link to={`/dashboard/connections/${encodeURIComponent(conn.id)}`} className="btn btn-sm btn-secondary" aria-label={`${t('connections.list.actions.models')} ${conn.label}`}><Boxes size={14} /> {t('connections.list.actions.models')}</Link>
                        {canManage && (
                          <>
                            <Link to={`/dashboard/connections/${encodeURIComponent(conn.id)}/edit`} className="btn btn-sm btn-secondary" aria-label={`${t('connections.list.actions.edit')} ${conn.label}`}><Edit2 size={14} /> {t('connections.list.actions.edit')}</Link>
                            <button type="button" className="btn btn-sm btn-secondary" title={conn.enabled ? t('connections.list.actions.disableHint') : t('connections.list.actions.enableHint')} onClick={() => (conn.enabled ? setConfirmDisable(conn) : void handleToggle(conn))} aria-label={`${conn.enabled ? t('connections.list.actions.disable') : t('connections.list.actions.enable')} ${conn.label}`}>
                              {conn.enabled ? <PowerOff size={14} /> : <Power size={14} />} {conn.enabled ? t('connections.list.actions.disable') : t('connections.list.actions.enable')}
                            </button>
                            <button type="button" className="btn btn-sm btn-danger" onClick={() => setConfirmDelete(conn)} aria-label={`${t('connections.list.actions.remove')} ${conn.label}`}><Trash2 size={14} /> {t('connections.list.actions.remove')}</button>
                          </>
                        )}
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            )}
            {canReadModels && visibleOrphans.length > 0 && (
              <div className="tree-orphans">
                <h3>{t('connections.tree.orphans', { count: orphans.length })}</h3>
                <ModelTable models={visibleOrphans} statusFilter={orphanStatus} onStatusFilter={setOrphanStatus} canWrite={canWriteModels} from={{}} onModelsChange={fn => setModels(fn)} onError={setError} />
                {canWriteModels && (
                  <div className="tree-add">
                    <Link to="/dashboard/models/new?from=connection" className="btn btn-sm"><Plus size={14} /> {t('connections.tree.addModel')}</Link>
                    <Link to="/dashboard/models/discover" className="btn btn-sm btn-secondary"><Telescope size={14} /> {t('connections.tree.discover')}</Link>
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
      {confirmDisable && (
        <ConfirmDialog
          message={t('connections.list.disableConfirm', { label: confirmDisable.label })}
          confirmLabel={t('connections.list.actions.disable')}
          onConfirm={() => void handleToggle(confirmDisable)}
          onCancel={() => setConfirmDisable(null)}
        />
      )}
      {confirmDelete && (
        <ConfirmDialog
          message={t('connections.list.deleteConfirm', { label: confirmDelete.label })}
          onConfirm={() => void handleDelete(confirmDelete)}
          onCancel={() => setConfirmDelete(null)}
        />
      )}
    </>
  );
}
