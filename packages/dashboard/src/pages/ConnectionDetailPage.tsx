import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, Plus, Trash2, Edit2, RefreshCw, Telescope, Power, PowerOff, ShieldOff } from 'lucide-react';
import {
  getConnections, deleteConnection, updateConnection, getModels, getProviders, getProviderHealth, syncConnection,
  type Connection, type Model, type ProviderHealth,
} from '../api';
import { ConfirmDialog } from '../components/ConfirmDialog';
import CatalogVerifiedNotice from '../components/CatalogVerifiedNotice';
import { ModelRows } from '../components/ModelRows';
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
  const canReadHealth = can('report:read');

  const [conn, setConn] = useState<Connection | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [models, setModels] = useState<Model[]>([]);
  const [health, setHealth] = useState<Map<string, ProviderHealth>>(new Map());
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
          if (canReadHealth) getProviderHealth().then(({ providers }) => live && setHealth(new Map(providers.map(p => [p.modelId, p])))).catch(enrichFailed);
        }
      })
      .catch(e => live && setError(e instanceof Error ? e.message : t('connections.list.errors.loadFailed')))
      .finally(() => live && setLoading(false));
    return () => { live = false; };
  }, [id, canRead]);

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
  const fresh = own.filter(m => m.isNew).length;
  const unavailable = own.filter(m => m.unavailable).length;

  async function handleSync(c: Connection) {
    setSyncing(true); setError(''); setNotice('');
    try {
      const sum = await syncConnection(c.id);
      setNotice(sum.catalogAvailable
        ? t('connections.list.sync.done', { label: c.label, added: sum.added.length, unavailable: sum.unavailable.length, restored: sum.restored.length, skipped: sum.skipped.length })
        : t('connections.list.sync.catalogUnavailable', { label: c.label }));
      if (canReadModels) setModels(await getModels().catch(() => models));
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
          <span className={`badge badge-${conn.providerId}`}>{providerLabel(conn.providerId)}</span>
          {conn.providerName && <span style={{ marginInlineStart: 6, fontSize: '0.75rem', color: 'var(--text-muted)' }}>{conn.providerName}</span>}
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
              <span className="toolbar-title">
                {t('connections.tree.modelCount', { count: own.length })}
                {fresh > 0 && <span style={{ color: 'var(--primary)' }}> · {t('connections.list.counts.new', { count: fresh })}</span>}
                {unavailable > 0 && <span style={{ color: 'var(--danger)' }}> · {t('connections.list.counts.unavailable', { count: unavailable })}</span>}
              </span>
              {canWriteModels && (
                <div className="toolbar-actions">
                  <Link to={`/dashboard/models/new?connection=${encodeURIComponent(conn.id)}&from=connection`} className="btn btn-primary"><Plus size={14} /> {t('connections.tree.addModel')}</Link>
                  {hasCatalog && canManage && (
                    <Link to={`/dashboard/models/discover?connection=${encodeURIComponent(conn.id)}`} className="btn btn-secondary"><Telescope size={14} /> {t('connections.tree.importFromCatalog')}</Link>
                  )}
                </div>
              )}
            </div>
            <ModelRows models={own} health={health} canWrite={canWriteModels} connectionId={conn.id} connectionEnabled={conn.enabled} onModelsChange={fn => setModels(fn)} onError={setError} />
          </>
        )}
      </div>
      {confirmDisable && <ConfirmDialog message={t('connections.list.disableConfirm', { label: conn.label })} confirmLabel={t('connections.list.actions.disable')} onConfirm={() => void handleToggle(conn)} onCancel={() => setConfirmDisable(false)} />}
      {confirmDelete && <ConfirmDialog message={t('connections.list.deleteConfirm', { label: conn.label })} onConfirm={() => void handleDelete(conn)} onCancel={() => setConfirmDelete(false)} />}
    </>
  );
}
