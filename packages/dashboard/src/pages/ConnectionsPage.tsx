import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Plus, Trash2, Edit2, Boxes, Plug, ShieldOff, ChevronRight, ChevronDown, FlaskConical, Telescope, RefreshCw, Search, X, Power, PowerOff } from 'lucide-react';
import {
  getConnections, deleteConnection, getModels, getProviders, deleteModel, setModelsEnabled, testModel, getProviderHealth, syncConnection,
  type Connection, type Model, type ProviderHealth,
} from '../api';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { ActionMenu, type ActionMenuItem } from '../components/ActionMenu';
import { Drawer } from '../components/Drawer';
import { ConnectionFormPage as ConnectionForm } from './ConnectionFormPage';
import { ModelFormPage as ModelForm } from './ModelFormPage';
import { useAuth } from '../AuthContext';
import { useProviderLabels } from '../hooks/useProviderLabels';
import { useFilterState } from '../hooks/useFilterState';
import { modelStatus, MODEL_STATUS_BADGE } from '../utils/models';

const ORPHAN = '__none__';
const HEALTH_COLOR: Record<ProviderHealth['status'], string> = {
  healthy: 'var(--success)', degraded: 'var(--warning)', unavailable: 'var(--danger)', cooldown: 'var(--text-muted)', nodata: 'var(--text-muted)',
};

// Worst first: a connection shows the most severe health among its models.
const HEALTH_SEVERITY: ProviderHealth['status'][] = ['unavailable', 'degraded', 'cooldown', 'healthy', 'nodata'];
const EXPANDED_KEY = 'connections-tree-expanded';
type DrawerState =
  | { kind: 'connection'; id?: string }
  | { kind: 'model'; modelId?: string; connectionId?: string };
const serializeIds = (v: Set<string>) => JSON.stringify([...v]);
const deserializeIds = (v: string) => new Set<string>(JSON.parse(v) as string[]);

export function ConnectionsPage() {
  const { t } = useTranslation();
  const { can } = useAuth();
  const providerLabel = useProviderLabels();
  const canRead = can('connections:read');
  const canManage = can('connections:manage');
  const canReadModels = can('model:read');
  const canWriteModels = can('model:write');
  const canReadHealth = can('report:read');
  const navigate = useNavigate();

  const [connections, setConnections] = useState<Connection[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [models, setModels] = useState<Model[]>([]);
  const [health, setHealth] = useState<Map<string, ProviderHealth>>(new Map());
  // Remembered across reloads, like the other list filters (useFilterState).
  const [expanded, setExpanded] = useFilterState<Set<string>>({ key: EXPANDED_KEY, defaultValue: new Set(), serialize: serializeIds, deserialize: deserializeIds });
  // ?connection=ID opens that connection (the way back from "Import from the catalog").
  const openId = useSearchParams()[0].get('connection');
  useEffect(() => { if (openId) setExpanded(prev => (prev.has(openId) ? prev : new Set(prev).add(openId))); }, [openId]);
  // Providers with catalog models: only those get "Import from the catalog" (others list upstream models with the CLI).
  const [catalogProviders, setCatalogProviders] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState('');
  const [tests, setTests] = useState<Record<string, 'loading' | { ok: boolean; latencyMs: number; error?: string }>>({});
  const [syncing, setSyncing] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [drawer, setDrawer] = useState<DrawerState | null>(null);
  // ponytail: dirty = any input event inside the drawer; custom pickers that do not fire one are not tracked.
  const dirty = useRef(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [confirmState, setConfirmState] = useState<{ message: string; onConfirm: () => void } | null>(null);

  useEffect(() => { if (canRead) void load(); else setLoading(false); }, [canRead]);

  async function load(silent = false) {
    if (!silent) setLoading(true);
    setError('');
    try {
      const conns = await getConnections();
      setConnections(conns);
      // Models and health only enrich the tree: a failure here must not hide the connections.
      const enrichFailed = () => setError(t('connections.tree.loadFailed'));
      if (canReadModels) getModels().then(setModels).catch(enrichFailed);
      if (canReadModels) getProviders().then(p => setCatalogProviders(new Set(Object.entries(p).filter(([, v]) => v.models.some(m => !m.deprecated)).map(([k]) => k)))).catch(() => {});
      if (canReadModels && canReadHealth) {
        getProviderHealth().then(({ providers }) => setHealth(new Map(providers.map(p => [p.modelId, p])))).catch(enrichFailed);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : t('connections.list.errors.loadFailed'));
    } finally {
      setLoading(false);
    }
  }

  function openDrawer(d: DrawerState) { dirty.current = false; setDrawer(d); }
  function requestClose() { if (dirty.current) setConfirmDiscard(true); else setDrawer(null); }
  function saved() { setDrawer(null); void load(true); }

  function handleDelete(conn: Connection) {
    setConfirmState({
      message: t('connections.list.deleteConfirm', { label: conn.label }),
      onConfirm: async () => {
        setConfirmState(null);
        setError('');
        try {
          await deleteConnection(conn.id);
          setConnections(cs => cs.filter(c => c.id !== conn.id));
        } catch (e) {
          setError(e instanceof Error ? e.message : t('connections.list.errors.deleteFailed'));
        }
      },
    });
  }

  async function handleSync(conn: Connection) {
    setSyncing(conn.id);
    setError('');
    setNotice('');
    try {
      const sum = await syncConnection(conn.id);
      setNotice(sum.catalogAvailable
        ? t('connections.list.sync.done', { label: conn.label, added: sum.added.length, unavailable: sum.unavailable.length, restored: sum.restored.length, skipped: sum.skipped.length })
        : t('connections.list.sync.catalogUnavailable', { label: conn.label }));
      if (canReadModels) setModels(await getModels().catch(() => models));
    } catch (e) {
      setError(e instanceof Error ? e.message : t('connections.list.sync.failed'));
    } finally {
      setSyncing(null);
    }
  }

  function toggle(id: string) {
    setExpanded(prev => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  }

  async function handleTest(id: string) {
    setTests(r => ({ ...r, [id]: 'loading' }));
    const result = await testModel(id);
    setTests(r => ({ ...r, [id]: result }));
  }

  async function toggleModel(m: Model) {
    setError('');
    try {
      const { models: updated } = await setModelsEnabled([m.id], m.enabled === false);
      const byId = new Map(updated.map(u => [u.id, u]));
      setModels(ms => ms.map(x => byId.get(x.id) ?? x));
    } catch (e) {
      setError(e instanceof Error ? e.message : t('models.page.state.failed'));
    }
  }

  function handleDeleteModel(m: Model) {
    setConfirmState({
      message: t('models.page.deleteConfirm', { id: m.id }),
      onConfirm: async () => {
        setConfirmState(null);
        setError('');
        try {
          await deleteModel(m.id);
          setModels(ms => ms.filter(x => x.id !== m.id));
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e));
        }
      },
    });
  }

  const knownIds = new Set(connections.map(c => c.id));
  const modelsOf = (connId: string) => models.filter(m => (connId === ORPHAN ? !m.connectionId || !knownIds.has(m.connectionId) : m.connectionId === connId));

  const q = search.trim().toLowerCase();
  const connMatches = (c: Connection) =>
    [c.label, providerLabel(c.providerId), c.providerName, c.endpoint].some(v => v?.toLowerCase().includes(q));
  const modelMatches = (m: Model) => m.id.toLowerCase().includes(q);
  /** With a filter on, a connection that matches itself keeps all its models; otherwise only the matching ones. */
  const shownModels = (connId: string, ownMatch: boolean) =>
    !q || ownMatch ? modelsOf(connId) : modelsOf(connId).filter(modelMatches);
  const visibleConnections = q
    ? connections.filter(c => connMatches(c) || (canReadModels && modelsOf(c.id).some(modelMatches)))
    : connections;
  const visibleOrphans = shownModels(ORPHAN, false);

  /** Worst health among the models of a connection; nothing when no model reports health. */
  function connectionHealth(connId: string): ProviderHealth['status'] | null {
    const found = modelsOf(connId).map(m => health.get(m.id)?.status).filter((x): x is ProviderHealth['status'] => !!x);
    return HEALTH_SEVERITY.find(s => found.includes(s)) ?? null;
  }

  function modelActions(m: Model): ActionMenuItem[] {
    return [
      { key: 'test', label: t('models.page.actions.test'), icon: <FlaskConical size={14} />, onSelect: () => void handleTest(m.id) },
      ...(canWriteModels ? [
        { key: 'edit', label: t('models.page.actions.edit'), icon: <Edit2 size={14} />, onSelect: () => openDrawer({ kind: 'model', modelId: m.id }) },
        ...(m.orphan ? [] : [{ key: 'toggle', label: m.enabled === false ? t('models.page.state.enableRow') : t('models.page.state.disableRow'), icon: m.enabled === false ? <Power size={14} /> : <PowerOff size={14} />, onSelect: () => void toggleModel(m) }]),
        { key: 'remove', label: t('models.page.actions.remove'), icon: <Trash2 size={14} />, danger: true, onSelect: () => handleDeleteModel(m) },
      ] : []),
    ];
  }

  function connectionActions(conn: Connection): ActionMenuItem[] {
    return [
      ...(canManage ? [{ key: 'edit', label: t('connections.list.actions.edit'), icon: <Edit2 size={14} />, onSelect: () => openDrawer({ kind: 'connection', id: conn.id }) }] : []),
      ...(canWriteModels ? [{ key: 'addModel', label: t('connections.tree.addModel'), icon: <Plus size={14} />, onSelect: () => openDrawer({ kind: 'model', connectionId: conn.id }) }] : []),
      { key: 'models', label: t('connections.list.actions.models'), icon: <Boxes size={14} />, onSelect: () => navigate(`/dashboard/models?connection=${encodeURIComponent(conn.id)}`) },
      ...(canManage ? [
        { key: 'sync', label: t('connections.list.actions.sync'), icon: <RefreshCw size={14} />, disabled: !conn.catalogSync || syncing !== null, title: conn.catalogSync ? undefined : t('connections.list.actions.syncOff'), onSelect: () => void handleSync(conn) },
        { key: 'remove', label: t('connections.list.actions.remove'), icon: <Trash2 size={14} />, danger: true, onSelect: () => handleDelete(conn) },
      ] : []),
    ];
  }

  function renderModels(connId: string, connEnabled = true, ownMatch = false, providerId?: string) {
    const list = shownModels(connId, ownMatch);
    return (
      <div className="tree-models">
        {list.length === 0 && <p className="tree-empty">{t('connections.tree.noModels')}</p>}
        {list.map(m => {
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
              {!connEnabled && st === 'enabled' && <span className="tree-model-info">{t('connections.list.status.disabled')}</span>}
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
              <ActionMenu ariaLabel={`${t('connections.tree.actions')} ${m.id}`} items={modelActions(m)} />
            </div>
          );
        })}
        {canWriteModels && (
          <div className="tree-add">
            <button type="button" className="btn btn-sm" onClick={() => openDrawer({ kind: 'model', ...(connId === ORPHAN ? {} : { connectionId: connId }) })}><Plus size={14} /> {t('connections.tree.addModel')}</button>
            {connId === ORPHAN
              ? <Link to="/dashboard/models/discover" className="btn btn-sm btn-secondary"><Telescope size={14} /> {t('connections.tree.discover')}</Link>
              : providerId && catalogProviders.has(providerId) && canManage && (
                <Link to={`/dashboard/models/discover?connection=${encodeURIComponent(connId)}`} className="btn btn-sm btn-secondary"><Telescope size={14} /> {t('connections.tree.importFromCatalog')}</Link>
              )}
          </div>
        )}
      </div>
    );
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

        {notice && <div role="status" className="form-error" style={{ marginBottom: 20, background: 'rgba(16,185,129,0.08)', color: 'var(--success)', borderColor: 'rgba(16,185,129,0.2)' }}>{notice}</div>}

        {loading ? (
          <div className="loading-center"><div className="spinner" /></div>
        ) : (
          <>
            <div className="toolbar">
              <span className="toolbar-title">
                {t('connections.list.count', { count: connections.length })}
              </span>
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
                <button className="btn btn-primary" onClick={() => openDrawer({ kind: 'connection' })}>
                  <Plus size={16} /> {t('connections.list.addConnection')}
                </button>
              )}
              </div>
            </div>

            {connections.length === 0 ? (
              <div className="empty-state"><Plug size={40} /><p>{t('connections.list.empty')}</p></div>
            ) : visibleConnections.length === 0 && visibleOrphans.length === 0 ? (
              <div className="empty-state"><Search size={40} /><p>{t('connections.tree.noMatch')}</p></div>
            ) : (
              <ul className="tree">
                {visibleConnections.map(conn => {
                  const ownMatch = !q || connMatches(conn);
                  // A filter opens the nodes whose models matched, without touching the remembered state.
                  const open = expanded.has(conn.id) || (!!q && !ownMatch);
                  return (
                  <li key={conn.id} className="tree-node">
                    <div
                      className={`tree-row${canManage ? ' is-clickable' : ''}`}
                      {...(canManage ? {
                        tabIndex: 0,
                        onClick: () => openDrawer({ kind: 'connection', id: conn.id }),
                        onKeyDown: (e: KeyboardEvent) => { if (e.target === e.currentTarget && e.key === 'Enter') openDrawer({ kind: 'connection', id: conn.id }); },
                      } : {})}
                    >
                      <div className="tree-main">
                        {canReadModels && (
                          <button
                            className="btn-icon"
                            aria-expanded={open}
                            aria-label={t('connections.tree.toggle', { label: conn.label })}
                            onClick={e => { e.stopPropagation(); toggle(conn.id); }}
                          >
                            {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                          </button>
                        )}
                        <span className="tree-title">
                          <span className="tree-label">{conn.label}</span>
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
                      <div className="tree-actions" onClick={e => e.stopPropagation()}>
                        {syncing === conn.id && <span className="spinner" role="status" aria-label={t('connections.list.actions.sync')} />}
                        <ActionMenu ariaLabel={`${t('connections.tree.actions')} ${conn.label}`} items={connectionActions(conn)} />
                      </div>
                    </div>
                    {canReadModels && open && renderModels(conn.id, conn.enabled, ownMatch, conn.providerId)}
                  </li>
                  );
                })}
              </ul>
            )}
            {canReadModels && visibleOrphans.length > 0 && (
              <div className="tree-orphans">
                <h3>{t('connections.tree.orphans', { count: modelsOf(ORPHAN).length })}</h3>
                {renderModels(ORPHAN)}
              </div>
            )}
          </>
        )}
      </div>
      {drawer && (
        <Drawer
          onClose={requestClose}
          title={drawer.kind === 'connection'
            ? (drawer.id ? t('connections.form.editTitle') : t('connections.form.addTitle'))
            : (drawer.modelId ? t('models.form.title.edit') : t('models.form.title.add'))}
        >
          <div onInput={() => { dirty.current = true; }}>
            {drawer.kind === 'connection'
              ? <ConnectionForm key={drawer.id ?? 'new'} id={drawer.id} onSaved={saved} onCancel={requestClose} />
              : <ModelForm key={drawer.modelId ?? `new-${drawer.connectionId ?? ''}`} modelId={drawer.modelId} connectionId={drawer.connectionId} onSaved={saved} onCancel={requestClose} />}
          </div>
        </Drawer>
      )}
      {confirmDiscard && (
        <ConfirmDialog
          message={t('common.unsavedChanges.message')}
          confirmLabel={t('common.unsavedChanges.leaveAnyway')}
          onConfirm={() => { setConfirmDiscard(false); setDrawer(null); }}
          onCancel={() => setConfirmDiscard(false)}
        />
      )}
      {confirmState && (
        <ConfirmDialog
          message={confirmState.message}
          onConfirm={confirmState.onConfirm}
          onCancel={() => setConfirmState(null)}
        />
      )}
    </>
  );
}
