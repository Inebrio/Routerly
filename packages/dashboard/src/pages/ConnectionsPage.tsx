import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate } from 'react-router-dom';
import { Plus, Trash2, Edit2, Plug, ShieldOff, Search, Power, PowerOff, Telescope, ChevronUp, ChevronDown, ChevronsUpDown } from 'lucide-react';
import {
  getConnections, deleteConnection, updateConnection, getModels, getProviderHealth, getUsage, getConnectionsQuota,
  type Connection, type Model, type ProviderHealth,
} from '../api';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { activePause } from '../components/ConnectionQuotaSection';
import { localTime } from '../utils/localTime';
import { ModelTable, type StatusFilter } from '../components/ModelTable';
import { Pagination } from '../components/Pagination';
import { TableSearch } from '../components/TableSearch';
import { QuotaWindowBars } from '../components/QuotaWindowBars';
import { usePolling } from '../hooks/usePolling';
import { RowAction } from '../components/RowAction';
import { useRowLink } from '../hooks/useRowLink';
import { ProviderBadge } from '../components/ProviderBadge';
import { useAuth } from '../AuthContext';
import { useProviderLabels } from '../hooks/useProviderLabels';
import { HEALTH_COLOR, modelStatus } from '../utils/models';

const PAGE_SIZE = 20;
type SortKey = 'name' | 'type' | 'models' | 'usage' | 'status';

/** List of connections as the portal's standard table: the row opens the connection page (`/connections/:id`), row actions are icons with a tooltip. */
export function ConnectionsPage() {
  const { t, i18n } = useTranslation();
  const rowLink = useRowLink();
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
  const [calls, setCalls] = useState<Map<string, number>>(new Map());
  const [sortKey, setSortKey] = useState<SortKey>('name');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const [page, setPage] = useState(1);

  useEffect(() => { if (canRead) void load(); else setLoading(false); }, [canRead]);

  // Live quota, apart from the list: it changes only these cells, never the order, the search or the page.
  const [quota, setQuota] = useState<Map<string, Awaited<ReturnType<typeof getConnectionsQuota>>[number]> | null>(null);
  const [quotaFailed, setQuotaFailed] = useState(false);
  const loadQuota = useCallback(async () => {
    if (!canRead) return;
    try {
      const list = await getConnectionsQuota();
      setQuota(new Map(list.map(c => [c.id, c])));
      setQuotaFailed(false);
    } catch {
      setQuotaFailed(true);
    }
  }, [canRead]);
  usePolling(loadQuota);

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
        [c.label, providerLabel(c.providerId), c.providerName, c.endpoint || c.resolvedEndpoint].some(v => v?.toLowerCase().includes(q))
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
  const sortTh = (k: SortKey, label: string, hint?: string) => (
    <th title={hint} style={{ cursor: 'pointer', userSelect: 'none' }} tabIndex={0} aria-sort={k === sortKey ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}
      onClick={() => handleSort(k)}
      onKeyDown={e => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); handleSort(k); } }}>
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
        {label}
        {k !== sortKey ? <ChevronsUpDown size={12} style={{ opacity: 0.4 }} /> : sortDir === 'asc' ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
      </span>
    </th>
  );

  /** Models of a connection: total, enabled, new to enable and unavailable (health lives on the connection page). */
  function renderCount(connId: string) {
    const own = modelsOf(connId);
    const enabled = own.filter(m => modelStatus(m) === 'enabled').length;
    const fresh = own.filter(m => modelStatus(m) === 'new').length;
    const unavailable = own.filter(m => m.unavailable).length;
    return (
      <span className="tree-count">
        {t('connections.tree.modelCount', { count: own.length })}
        {own.length > 0 && <span> · {t('connections.list.counts.enabled', { count: enabled })}</span>}
        {fresh > 0 && <span style={{ color: 'var(--primary)' }}> · {t('connections.list.counts.newToEnable', { count: fresh })}</span>}
        {unavailable > 0 && <span style={{ color: 'var(--danger)' }}> · {t('connections.list.counts.unavailable', { count: unavailable })}</span>}
      </span>
    );
  }

  /** Quota windows of a connection, with the state of the provider read when it is not simply fine. */
  function renderQuota(connId: string, href: string) {
    const own = quota?.get(connId);
    if (!own) return null;
    const windows = own.windows ?? [];
    const read = own.providerRead;
    // A provider with no reader has nothing to turn on; «off» and «no endpoint» only matter when there is nothing to show.
    const state = read && (read.state === 'disabled' && !read.supported ? 'unsupported' : read.state);
    const note = state && state !== 'ok' && (windows.length === 0 || state === 'stale' || state === 'unavailable') ? state : null;
    const error = read && state !== 'disabled' && state !== 'unsupported' ? read.errorCategory : null;
    const words = [
      windows.length === 0 ? t('connections.quota.noReading') : null,
      note ? t(`connections.quota.short.${note}`) : null,
      error ? t(`connections.quota.read.error.${error}`) : null,
    ].filter(Boolean).join(' · ');
    return (
      <>
        <QuotaWindowBars compact windows={windows} moreHref={href} />
        {words && <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>{words}</div>}
      </>
    );
  }

  if (!canRead) {
    return (
      <>
        <div className="page-body">
          <div className="empty-state"><ShieldOff size={40} /><p>{t('connections.list.noPermission')}</p></div>
        </div>
      </>
    );
  }

  return (
    <>
      <div className="page-body">
        <p style={{ color: 'var(--text-secondary)', margin: '0 0 16px' }}>{t('connections.list.subtitle')}</p>
        {error && (
          // Scrolled into view: with a long list the banner sits above the fold and the failed removal looked silent.
          <div className="form-error" role="alert" style={{ marginBottom: 20 }} ref={el => el?.scrollIntoView?.({ block: 'center' })}>{error}</div>
        )}

        {loading ? (
          <div className="loading-center"><div className="spinner" /></div>
        ) : (
          <>
            {quotaFailed && <div className="form-error" role="alert">{t(quota ? 'connections.quota.read.updateFailed' : 'connections.form.quota.live.error')}</div>}
            <div className="toolbar">
              <span className="toolbar-title">{t('connections.list.count', { count: connections.length })}</span>
              <div className="toolbar-actions">
                <TableSearch value={search} onChange={setSearch} label={t('connections.tree.search')} clearLabel={t('connections.tree.searchClear')} />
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
                          {canReadModels && sortTh('models', t('routers.list.columns.models'), t('connections.list.columns.modelsHint'))}
                          {canReadModels && canReadHealth && sortTh('usage', `${t('common.limitRows.metric.calls')} · ${t('common.limitRows.rollingUnit.month')}`, t('connections.list.columns.usageHint'))}
                          {sortTh('status', t('models.page.columns.status'))}
                          <th>{t('connections.quota.title')}</th>
                          <th></th>
                        </tr>
                      </thead>
                      <tbody>
                        {pageRows.map(conn => {
                          const href = `/dashboard/connections/${encodeURIComponent(conn.id)}`;
                          return (
                            <tr key={conn.id} {...rowLink(href)}>
                              <td><Link to={`/dashboard/connections/${encodeURIComponent(conn.id)}`} className="tree-label">{conn.label}</Link></td>
                              <td>
                                <ProviderBadge providerId={conn.providerId} providerName={conn.providerName} />
                              </td>
                              <td className="mono" style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{conn.endpoint || conn.resolvedEndpoint || '—'}</td>
                              {canReadModels && <td>{renderCount(conn.id)}</td>}
                              {canReadModels && canReadHealth && (
                                <td title={t('connections.list.columns.usageHint')}>{callsOf(conn.id).toLocaleString()}</td>
                              )}
                              <td style={{ color: conn.enabled ? 'var(--success)' : 'var(--text-muted)' }}>
                                {conn.enabled ? t('connections.list.status.enabled') : t('connections.list.status.disabled')}
                                {(() => {
                                  const live = quota?.get(conn.id);
                                  const p = activePause(live ? live.pause : conn.pause);
                                  return p && (
                                    <span className="badge badge-warning" style={{ marginInlineStart: 8 }}>
                                      {t(p.scope === 'models' ? 'connections.list.status.modelsPaused' : 'connections.list.status.paused', { time: localTime(p.until, i18n.language) })}
                                    </span>
                                  );
                                })()}
                              </td>
                              <td data-testid={`quota-${conn.id}`}>{renderQuota(conn.id, href)}</td>
                              <td style={{ whiteSpace: 'nowrap' }}>
                                {canManage && (
                                  <span style={{ display: 'inline-flex', gap: 6 }}>
                                    <RowAction to={`/dashboard/connections/${encodeURIComponent(conn.id)}/edit`} label={t('connections.list.actions.edit')} name={`${t('connections.list.actions.edit')} ${conn.label}`} icon={<Edit2 size={14} />} />
                                    <RowAction label={conn.enabled ? t('connections.list.actions.disableHint') : t('connections.list.actions.enableHint')} onClick={() => (conn.enabled ? setConfirmDisable(conn) : void handleToggle(conn))} name={`${conn.enabled ? t('connections.list.actions.disable') : t('connections.list.actions.enable')} ${conn.label}`} icon={conn.enabled ? <PowerOff size={14} /> : <Power size={14} />} />
                                    <RowAction danger label={t('connections.list.actions.remove')} onClick={() => setConfirmDelete(conn)} name={`${t('connections.list.actions.remove')} ${conn.label}`} icon={<Trash2 size={14} />} />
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
