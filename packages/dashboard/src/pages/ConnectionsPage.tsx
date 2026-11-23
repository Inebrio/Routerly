import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate } from 'react-router-dom';
import { Plus, Trash2, Edit2, Plug, ShieldOff, Search, X, Power, PowerOff, Telescope, ChevronUp, ChevronDown, ChevronsUpDown } from 'lucide-react';
import {
  getConnections, deleteConnection, updateConnection, getModels, getProviderHealth, getUsage,
  type Connection, type Model, type ProviderHealth,
} from '../api';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { ModelRows, HEALTH_COLOR } from '../components/ModelRows';
import { Pagination } from '../components/Pagination';
import { useAuth } from '../AuthContext';
import { useProviderLabels } from '../hooks/useProviderLabels';

// Worst first: a connection shows the most severe health among its models.
const HEALTH_SEVERITY: ProviderHealth['status'][] = ['unavailable', 'degraded', 'cooldown', 'healthy', 'nodata'];

const PAGE_SIZE = 20;
type SortKey = 'name' | 'type' | 'models' | 'usage' | 'status';

/** List of connections as the portal's standard table: the row opens the connection page (`/connections/:id`), row actions are icons with a tooltip. */
export function ConnectionsPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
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
  const [confirmDisable, setConfirmDisable] = useState<Connection | null>(null);
  const [calls, setCalls] = useState<Map<string, number>>(new Map());
  const [sortKey, setSortKey] = useState<SortKey>('name');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const [page, setPage] = useState(1);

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
      // Monthly calls per model (one request, no records): summed per connection below.
      if (canReadModels && canReadHealth) {
        getUsage('monthly', undefined, undefined, undefined, 1, 1)
          .then(u => setCalls(new Map(Object.entries(u.byModel).map(([id, e]) => [id, e.calls]))))
          .catch(enrichFailed);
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

  const callsOf = (connId: string) => modelsOf(connId).reduce((n, m) => n + (calls.get(m.id) ?? 0), 0);
  const sortVal = (c: Connection): string | number => {
    switch (sortKey) {
      case 'type': return providerLabel(c.providerId).toLowerCase();
      case 'models': return modelsOf(c.id).length;
      case 'usage': return callsOf(c.id);
      case 'status': return c.enabled ? 0 : 1;
      default: return c.label.toLowerCase();
    }
  };
  const sorted = [...visibleConnections].sort((a, b) => {
    const x = sortVal(a); const y = sortVal(b);
    return (x < y ? -1 : x > y ? 1 : 0) * (sortDir === 'asc' ? 1 : -1);
  });
  const totalPages = Math.max(1, Math.ceil(sorted.length / PAGE_SIZE));
  const pageRows = sorted.slice((Math.min(page, totalPages) - 1) * PAGE_SIZE, Math.min(page, totalPages) * PAGE_SIZE);
  function handleSort(k: SortKey) {
    if (k === sortKey) setSortDir(d => (d === 'asc' ? 'desc' : 'asc')); else { setSortKey(k); setSortDir('asc'); }
    setPage(1);
  }
  const sortTh = (k: SortKey, label: string) => (
    <th style={{ cursor: 'pointer', userSelect: 'none' }} tabIndex={0} aria-sort={k === sortKey ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}
      onClick={() => handleSort(k)}
      onKeyDown={e => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); handleSort(k); } }}>
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
        {label}
        {k !== sortKey ? <ChevronsUpDown size={12} style={{ opacity: 0.4 }} /> : sortDir === 'asc' ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
      </span>
    </th>
  );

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
              <>
                {sorted.length > 0 && (
                  <div className="table-wrap" style={{ overflowX: 'auto' }}>
                    <table className="table-compact">
                      <thead>
                        <tr>
                          {sortTh('name', t('routers.list.columns.name'))}
                          {sortTh('type', t('settings.notifications.list.columns.type'))}
                          <th>{t('models.page.columns.endpoint')}</th>
                          {canReadModels && sortTh('models', t('routers.list.columns.models'))}
                          {canReadModels && canReadHealth && sortTh('usage', t('app.nav.usage'))}
                          {sortTh('status', t('models.page.columns.status'))}
                          <th></th>
                        </tr>
                      </thead>
                      <tbody>
                        {pageRows.map(conn => {
                          const open = () => navigate(`/dashboard/connections/${encodeURIComponent(conn.id)}`);
                          return (
                            <tr key={conn.id} style={{ cursor: 'pointer' }} tabIndex={0} onClick={open}
                              onKeyDown={e => { if (e.target === e.currentTarget && e.key === 'Enter') open(); }}>
                              <td><Link to={`/dashboard/connections/${encodeURIComponent(conn.id)}`} className="tree-label" onClick={e => e.stopPropagation()}>{conn.label}</Link></td>
                              <td>
                                <span className={`badge badge-${conn.providerId}`}>{providerLabel(conn.providerId)}</span>
                                {/* A custom connection is only telling once it says what it points at (T205) */}
                                {conn.providerName && (
                                  <span style={{ marginInlineStart: 6, fontSize: '0.75rem', color: 'var(--text-muted)' }}>{conn.providerName}</span>
                                )}
                              </td>
                              <td className="mono" style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{conn.endpoint || '—'}</td>
                              {canReadModels && <td>{renderCount(conn.id)}</td>}
                              {canReadModels && canReadHealth && (
                                <td title={`${t('common.limitRows.metric.calls')} · ${t('common.limitRows.rollingUnit.month')}`}>{callsOf(conn.id)}</td>
                              )}
                              <td style={{ color: conn.enabled ? 'var(--success)' : 'var(--text-muted)' }}>
                                {conn.enabled ? t('connections.list.status.enabled') : t('connections.list.status.disabled')}
                              </td>
                              <td style={{ whiteSpace: 'nowrap' }} onClick={e => e.stopPropagation()}>
                                {canManage && (
                                  <span style={{ display: 'inline-flex', gap: 6 }}>
                                    <Link to={`/dashboard/connections/${encodeURIComponent(conn.id)}/edit`} className="btn-icon" title={t('connections.list.actions.edit')} aria-label={`${t('connections.list.actions.edit')} ${conn.label}`}><Edit2 size={15} /></Link>
                                    <button type="button" className="btn-icon" title={conn.enabled ? t('connections.list.actions.disableHint') : t('connections.list.actions.enableHint')} onClick={() => (conn.enabled ? setConfirmDisable(conn) : void handleToggle(conn))} aria-label={`${conn.enabled ? t('connections.list.actions.disable') : t('connections.list.actions.enable')} ${conn.label}`}>
                                      {conn.enabled ? <PowerOff size={15} /> : <Power size={15} />}
                                    </button>
                                    <button type="button" className="btn-icon danger" title={t('connections.list.actions.remove')} onClick={() => setConfirmDelete(conn)} aria-label={`${t('connections.list.actions.remove')} ${conn.label}`}><Trash2 size={15} /></button>
                                  </span>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
                <Pagination page={Math.min(page, totalPages)} totalPages={totalPages} onPage={setPage} total={t('connections.list.count', { count: sorted.length })} />
              </>
            )}
            {canReadModels && visibleOrphans.length > 0 && (
              <div className="tree-orphans">
                <h3>{t('connections.tree.orphans', { count: orphans.length })}</h3>
                <ModelRows models={visibleOrphans} health={health} canWrite={canWriteModels} onModelsChange={fn => setModels(fn)} onError={setError} />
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
