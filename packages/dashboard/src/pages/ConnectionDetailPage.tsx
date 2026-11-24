import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, Plus, Trash2, Edit2, RefreshCw, Telescope, Power, PowerOff, ShieldOff, ListRestart } from 'lucide-react';
import {
  getConnections, deleteConnection, updateConnection, getModels, getProviders, syncConnection, getConnectionModels, getConnectionCatalog,
  type ApiError, type Connection, type Model, type UpstreamModelRow, type ConnectionCatalogEntry,
} from '../api';
import { ConfirmDialog } from '../components/ConfirmDialog';
import CatalogVerifiedNotice from '../components/CatalogVerifiedNotice';
import { ModelTable, type OfferedRow, type StatusFilter } from '../components/ModelTable';
import { ProviderBadge } from '../components/ProviderBadge';
import { useAuth } from '../AuthContext';
import { useProviderLabels } from '../hooks/useProviderLabels';
import { isVerifiedCatalogModel } from '@routerly/shared';

/** One connection and its models (`/connections/:id`). Every action is a visible button; forms are separate pages. */
export function ConnectionDetailPage() {
  const { t } = useTranslation();
  const { can } = useAuth();
  const providerLabel = useProviderLabels();
  const navigate = useNavigate();
  const { id = '' } = useParams<{ id: string }>();
  const canRead = can('connections:read');
  const canManage = can('connections:manage');
  const canReadModels = can('model:read');
  const canWriteModels = can('model:write');

  const [conn, setConn] = useState<Connection | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [models, setModels] = useState<Model[]>([]);
  const [statusFilter, setStatusFilter] = useState<StatusFilter | ''>('');
  // What the provider says it serves: absent until read; `listing` carries why it cannot be (honest state, never "nothing offered").
  const [upstream, setUpstream] = useState<UpstreamModelRow[] | null>(null);
  const [listing, setListing] = useState<{ kind: 'ok' | 'unsupported' | 'error'; reason?: string }>({ kind: 'ok' });
  const [catalog, setCatalog] = useState<ConnectionCatalogEntry[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [hasCatalog, setHasCatalog] = useState(false);
  const [catalogListed, setCatalogListed] = useState(false);
  const [verifiedDates, setVerifiedDates] = useState<Array<string | undefined>>([]);
  const [syncing, setSyncing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmDisable, setConfirmDisable] = useState(false);

  useEffect(() => {
    if (!canRead) { setLoading(false); return; }
    let live = true;
    setLoading(true);
    getConnections()
      .then(cs => {
        if (!live) return;
        const found = cs.find(c => c.id === id) ?? null;
        setConn(found);
        // Models and health only enrich the page: a failure here must not hide the connection.
        const enrichFailed = () => live && setError(t('connections.tree.loadFailed'));
        if (found && canReadModels) {
          getModels().then(ms => live && setModels(ms)).catch(enrichFailed);
          getProviders().then(p => {
            if (!live) return;
            const entries = (p[found.providerId]?.models ?? []).filter(m => !m.deprecated);
            const verified = entries.filter(isVerifiedCatalogModel);
            setCatalogListed(entries.length > 0);
            setHasCatalog(verified.length > 0);
            setVerifiedDates(verified.map(m => m.verified?.at));
          }).catch(() => {});
          if (live) void loadUpstream(found, false);
        }
      })
      .catch(e => live && setError(e instanceof Error ? e.message : t('connections.list.errors.loadFailed')))
      .finally(() => live && setLoading(false));
    return () => { live = false; };
  }, [id, canRead]);

  // The provider's own list (cached 10 min by the service) and the catalog entries that price it.
  async function loadUpstream(c: Connection, refresh: boolean) {
    setRefreshing(true);
    try {
      const [res, cat] = await Promise.all([
        getConnectionModels(c.id, refresh),
        getConnectionCatalog(c.id).catch(() => [] as ConnectionCatalogEntry[]),
      ]);
      setUpstream(res.models); setCatalog(cat); setListing({ kind: 'ok' });
    } catch (e) {
      setUpstream(null);
      const unsupported = (e as ApiError).code === 'connection_listing_unsupported';
      setListing({ kind: unsupported ? 'unsupported' : 'error', reason: e instanceof Error ? e.message : '' });
    } finally { setRefreshing(false); }
  }

  const back = (
    <Link to="/dashboard/connections" className="btn-icon" style={{ marginBottom: 16, display: 'inline-flex', padding: 4, width: 'fit-content' }}>
      <ArrowLeft size={16} /><span style={{ marginInlineStart: 6, fontSize: '0.8rem', fontWeight: 500 }}>{t('connections.form.backToConnections')}</span>
    </Link>
  );

  if (!canRead) {
    return (
      <>
        <div className="page-header">{back}<h1>{t('connections.list.title')}</h1></div>
        <div className="page-body"><div className="empty-state"><ShieldOff size={40} /><p>{t('connections.list.noPermission')}</p></div></div>
      </>
    );
  }
  if (loading) return <div className="page-body"><div className="loading-center"><div className="spinner" /></div></div>;
  if (!conn) {
    return (
      <>
        <div className="page-header">{back}<h1>{t('connections.list.title')}</h1></div>
        <div className="page-body">
          {error && <div className="form-error" role="alert">{error}</div>}
          <div className="empty-state"><p>{t('connections.detail.notFound')}</p></div>
        </div>
      </>
    );
  }

  const own = models.filter(m => m.connectionId === conn.id);
  const entryOf = new Map(catalog.map(e => [e.id.replace(/^models\//, '').replace(/:latest$/, ''), e]));
  const offered: OfferedRow[] = (upstream ?? []).filter(u => !u.configured).map(u => {
    const e = entryOf.get(u.id.replace(/^models\//, '').replace(/:latest$/, ''));
    return {
      id: u.id, kind: u.kind, inCatalog: u.inCatalog,
      ...(e ? { input: e.pricing.inputPer1kTokens * 1000, output: e.pricing.outputPer1kTokens * 1000, ...(e.contextWindow ? { context: e.contextWindow } : {}) } : {}),
    };
  });

  async function handleSync(c: Connection) {
    setSyncing(true); setError(''); setNotice('');
    try {
      const sum = await syncConnection(c.id);
      setNotice(sum.catalogAvailable
        ? t('connections.list.sync.done', { label: c.label, added: sum.added.length, unavailable: sum.unavailable.length, restored: sum.restored.length, skipped: sum.skipped.length })
          + (sum.notVerified ? ` ${t('catalog.syncNotVerified', { count: sum.notVerified })}` : '')
          + (sum.upstream?.some(u => u.status === 'error') ? ` ${t('connections.detail.listing.syncSkipped', { reason: sum.upstream.find(u => u.status === 'error')?.error ?? '' })}` : '')
        : t('connections.list.sync.catalogUnavailable', { label: c.label }));
      if (canReadModels) setModels(await getModels().catch(() => models));
      await loadUpstream(c, true);
    } catch (e) {
      setError(e instanceof Error ? e.message : t('connections.list.sync.failed'));
    } finally {
      setSyncing(false);
    }
  }

  async function handleToggle(c: Connection) {
    setConfirmDisable(false);
    setError('');
    try {
      const updated = await updateConnection(c.id, { enabled: !c.enabled });
      setConn({ ...c, enabled: updated.enabled });
    } catch (e) {
      setError(e instanceof Error ? e.message : t('connections.form.errors.updateFailed'));
    }
  }

  async function handleDelete(c: Connection) {
    setConfirmDelete(false);
    setError('');
    try {
      await deleteConnection(c.id);
      navigate('/dashboard/connections');
    } catch (e) {
      setError(e instanceof Error ? e.message : t('connections.list.errors.deleteFailed'));
    }
  }

  return (
    <>
      <div className="page-header">
        {back}
        <h1>{conn.label}</h1>
        <p>
          <ProviderBadge providerId={conn.providerId} providerName={conn.providerName} />
          <span className="mono tree-endpoint" style={{ marginInlineStart: 10 }}>{conn.endpoint || '—'}</span>
          <span style={{ marginInlineStart: 10, color: conn.enabled ? 'var(--success)' : 'var(--text-muted)' }}>
            {conn.enabled ? t('connections.list.status.enabled') : t('connections.list.status.disabled')}
          </span>
        </p>
      </div>
      <div className="page-body">
        {error && <div className="form-error" role="alert" style={{ marginBottom: 20 }}>{error}</div>}
        {notice && <div role="status" className="form-error" style={{ marginBottom: 20, background: 'rgba(16,185,129,0.08)', color: 'var(--success)', borderColor: 'rgba(16,185,129,0.2)' }}>{notice}</div>}

        {(catalogListed || conn.catalogSync) && <CatalogVerifiedNotice dates={verifiedDates} provider={providerLabel(conn.providerId)} />}

        {canManage && (
          <div className="toolbar" style={{ marginBottom: 16 }}>
            <div className="toolbar-actions" style={{ flexWrap: 'wrap' }}>
              <Link to={`/dashboard/connections/${encodeURIComponent(conn.id)}/edit`} className="btn btn-secondary"><Edit2 size={14} /> {t('connections.list.actions.edit')}</Link>
              <button type="button" className="btn btn-secondary" title={conn.enabled ? t('connections.list.actions.disableHint') : t('connections.list.actions.enableHint')} onClick={() => (conn.enabled ? setConfirmDisable(true) : void handleToggle(conn))}>
                {conn.enabled ? <PowerOff size={14} /> : <Power size={14} />} {conn.enabled ? t('connections.list.actions.disable') : t('connections.list.actions.enable')}
              </button>
              <button type="button" className="btn btn-secondary" disabled={!conn.catalogSync || syncing} title={conn.catalogSync ? undefined : t('connections.list.actions.syncOff')} onClick={() => void handleSync(conn)}>
                {syncing ? <span className="spinner" role="status" aria-label={t('connections.list.actions.sync')} /> : <RefreshCw size={14} />} {t('connections.list.actions.sync')}
              </button>
              <button type="button" className="btn btn-danger" onClick={() => setConfirmDelete(true)}><Trash2 size={14} /> {t('connections.list.actions.remove')}</button>
            </div>
          </div>
        )}

        {canReadModels && (
          <>
            <div className="toolbar">
              <div className="toolbar-actions">
                <button type="button" className="btn btn-secondary" disabled={refreshing} onClick={() => void loadUpstream(conn, true)}>
                  {refreshing ? <span className="spinner" aria-hidden="true" /> : <ListRestart size={14} />} {t('connections.detail.listing.refresh')}
                </button>
                {canWriteModels && <Link to={`/dashboard/models/new?connection=${encodeURIComponent(conn.id)}&from=connection`} className="btn btn-primary"><Plus size={14} /> {t('connections.tree.addModel')}</Link>}
                {canWriteModels && (
                  // The provider's list covers the import; the catalog browser stays for providers whose list cannot be read.
                  hasCatalog && canManage && listing.kind !== 'ok' && (
                    <Link to={`/dashboard/models/discover?connection=${encodeURIComponent(conn.id)}`} className="btn btn-secondary"><Telescope size={14} /> {t('connections.tree.importFromCatalog')}</Link>
                  )
                )}
              </div>
            </div>
            {listing.kind === 'error' && <div role="status" className="notice-info" style={{ marginBottom: 12 }}>{t('connections.detail.listing.failed', { reason: listing.reason ?? '' })}</div>}
            {listing.kind === 'unsupported' && <div role="status" className="notice-info" style={{ marginBottom: 12 }}>{t('connections.detail.listing.unsupported')}</div>}
            <ModelTable
              models={own}
              offered={offered}
              connectionId={conn.id}
              statusFilter={statusFilter}
              onStatusFilter={setStatusFilter}
              canWrite={canWriteModels}
              from={{ connectionId: conn.id }}
              onModelsChange={fn => setModels(fn)}
              onAdded={() => { void getModels().then(setModels).catch(() => {}); void loadUpstream(conn, false); }}
              onError={setError}
            />
          </>
        )}
      </div>
      {confirmDisable && <ConfirmDialog message={t('connections.list.disableConfirm', { label: conn.label })} confirmLabel={t('connections.list.actions.disable')} onConfirm={() => void handleToggle(conn)} onCancel={() => setConfirmDisable(false)} />}
      {confirmDelete && <ConfirmDialog message={t('connections.list.deleteConfirm', { label: conn.label })} onConfirm={() => void handleDelete(conn)} onCancel={() => setConfirmDelete(false)} />}
    </>
  );
}
