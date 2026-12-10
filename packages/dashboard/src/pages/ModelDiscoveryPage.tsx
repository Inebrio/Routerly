import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Search, X, Globe, HardDrive, ArrowLeft, ChevronLeft, ChevronRight, Check, Download, ChevronsUpDown, ChevronUp, ChevronDown, ShieldOff } from 'lucide-react';
import { getModelCatalog, getConnectionCatalog, getConnections, importCatalogModels, type ApiError, type CatalogEntry, type Connection } from '../api';
import { EmptyState } from '../components/EmptyState';
import { MultiSelect } from '../components/MultiSelect';
import { Toggle } from '../components/Toggle';
import { SegmentedChoice } from '../components/SegmentedChoice';
import { useRowSelection } from '../hooks/useRowSelection';
import { useAuth } from '../AuthContext';

const PAGE_SIZE = 25;

type CtxFilter = 'all' | 'small' | 'medium' | 'large' | 'xl';
type PriceFilter = 'all' | 'free' | 'low' | 'mid' | 'high';
type SortCol = 'model' | 'provider' | 'context' | 'input' | 'output';
type SortDir = 'asc' | 'desc';

function FilterLabel({ children }: { children: React.ReactNode }) {
  return (
    <span style={{ fontSize: '0.68rem', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--text-muted)' }}>
      {children}
    </span>
  );
}

function fmtPricePer1M(per1kTokens: number): string {
  const p = per1kTokens * 1000;
  if (p >= 10) return `$${p.toFixed(0)}`;
  if (p >= 1)  return `$${p.toFixed(2).replace(/\.?0+$/, '')}`;
  return `$${p.toFixed(4).replace(/\.?0+$/, '')}`;
}

function fmtCtx(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  return `${Math.round(n / 1000)}k`;
}

function matchCtx(e: CatalogEntry, f: CtxFilter): boolean {
  const c = e.contextWindow;
  if (f === 'small')  return c < 32_000;
  if (f === 'medium') return c >= 32_000 && c <= 200_000;
  if (f === 'large')  return c > 200_000 && c <= 1_000_000;
  if (f === 'xl')     return c > 1_000_000;
  return true;
}

function matchPrice(e: CatalogEntry, f: PriceFilter): boolean {
  if (f === 'free') return !!e.local;
  if (f === 'all') return true;
  if (e.billing === 'subscription') return false; // included in a subscription: not free, not in a price bracket
  if (!e.pricing) return false; // price not published: in no price bracket
  const inp = e.pricing.inputPer1kTokens * 1000;
  if (f === 'low')  return !e.local && inp < 1;
  if (f === 'mid')  return !e.local && inp >= 1 && inp <= 5;
  if (f === 'high') return !e.local && inp > 5;
  return true;
}

type ModelKind = 'chat' | 'embedding' | 'decision';
const MODEL_KINDS: ModelKind[] = ['chat', 'embedding', 'decision'];
/** Same source of the type as the Models table: the catalog `kind`, legacy flags for older services. */
const entryKind = (e: CatalogEntry): ModelKind => e.kind ?? (e.decision ? 'decision' : e.embedding ? 'embedding' : 'chat');

export function ModelDiscoveryPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { can } = useAuth();
  const canRead = can('model:read');
  // ?connection=ID: import mode. The connection is fixed, the catalog is its provider's, rows are selectable.
  const connectionId = useSearchParams()[0].get('connection') ?? undefined;
  // The per-row Add (model form, e.g. to override prices) carries the connection through the form and back.
  const connQs = connectionId ? `&connection=${encodeURIComponent(connectionId)}&from=discover` : '';
  const canImport = !!connectionId && can('model:write') && can('connections:manage');
  const [connection, setConnection] = useState<Connection | null>(null);
  const { selected, toggle: toggleRow, clear: clearSelected, isPageSelected, togglePage } = useRowSelection();
  const [enableNow, setEnableNow] = useState(true);
  const [importing, setImporting] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [entries, setEntries] = useState<CatalogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // The account's authorization is gone: the error offers the way to authorize again.
  const [reauthorize, setReauthorize] = useState(false);
  const [search, setSearch] = useState('');
  const [selectedProviders, setSelectedProviders] = useState<string[]>([]);
  const [ctxFilter, setCtxFilter] = useState<CtxFilter>('all');
  const [priceFilter, setPriceFilter] = useState<PriceFilter>('all');
  const [onlyConfigured, setOnlyConfigured] = useState(false);
  const [kindFilter, setKindFilter] = useState<ModelKind | ''>('');
  // Import kind: '' = as in the catalog (no kind sent).
  const [importKind, setImportKind] = useState<ModelKind | ''>('');
  const [page, setPage] = useState(1);
  const [sortCol, setSortCol] = useState<SortCol>('model');
  const [sortDir, setSortDir] = useState<SortDir>('asc');

  useEffect(() => {
    if (!canRead) { setLoading(false); return; }
    // The connection is read on its own: the title keeps its name when the catalog fails.
    const readConnection = connectionId
      ? getConnections().then(conns => setConnection(conns.find(c => c.id === connectionId) ?? null))
      : Promise.resolve();
    Promise.allSettled([loadEntries().then(setEntries), readConnection])
      .then(results => {
        const failed = results.find(r => r.status === 'rejected');
        if (failed) fail(failed.reason, setError);
      })
      .finally(() => setLoading(false));
  }, [connectionId]);

  // Connection mode: the catalog of that provider, `present` = already on this connection (shown as isConfigured).
  // A provider the catalog has no models for is not a failure: the page shows the empty state below.
  const loadEntries = async (): Promise<CatalogEntry[]> => connectionId
    ? (await getConnectionCatalog(connectionId).catch((e: ApiError) => { if (e.code === 'connection_without_catalog') return []; throw e; }))
      .map(({ present, ...e }) => ({ ...e, isConfigured: present }))
    : getModelCatalog();
  // Local models and a published zero price read the same translated "free".
  const priceCell = (e: CatalogEntry, per1k: number | undefined) =>
    e.billing === 'subscription' && !per1k ? <span className="text-muted" title={t('common.cost.subscriptionHint')}>{t('common.cost.subscription')}</span>
      : e.local || per1k === 0 ? <span style={{ color: 'var(--success, #22c55e)', fontWeight: 600, fontSize: '0.82rem' }}>{t('models.discovery.free')}</span>
      : per1k !== undefined ? fmtPricePer1M(per1k)
      : <span className="text-muted" title={t('models.table.untrackedHint')}>{t('models.table.untracked')}</span>;
  const selectable = (e: CatalogEntry) => !e.isConfigured;
  function fail(e: unknown, show: (message: string) => void) {
    if ((e as ApiError).code === 'authorization_expired') setReauthorize(true);
    show((e as Error).message);
  }
  const reauthorizeLink = reauthorize && connectionId && can('connections:manage') && (
    <Link className={error ? 'btn btn-primary' : undefined} to={`/dashboard/connections/${encodeURIComponent(connectionId)}/edit`}>{t('connections.form.copilot.reauthorize')}</Link>
  );
  // Nothing to filter or list: the page shows the empty state instead of the filters.
  const nothingProposed = !loading && !error && entries.length === 0;

  async function doImport() {
    if (!connectionId || selected.size === 0) return;
    setImporting(true); setNotice(null); setReauthorize(false);
    try {
      const res = await importCatalogModels(connectionId, [...selected], enableNow, importKind || undefined);
      const label = connection?.label ?? connectionId;
      const skipped = res.skipped.map(s => `${s.upstreamModelId} (${t(`models.discovery.import.skipReason.${s.reason}`)})`).join(', ');
      setNotice({
        ok: res.added.length > 0,
        text: [res.added.length ? t('models.discovery.import.imported', { count: res.added.length, label }) : t('models.discovery.import.importedNone'),
          skipped ? t('models.discovery.import.skipped', { list: skipped }) : ''].filter(Boolean).join(' '),
      });
      clearSelected();
      setEntries(await loadEntries());
    } catch (e) {
      const code = (e as ApiError).code;
      const known = code === 'kind_conflict' || code === 'kind_not_supported';
      fail(e, error => setNotice({ ok: false, text: t('models.discovery.import.importFailed', { error: known ? t(`models.form.kind.errors.${code}`) : error }) }));
    } finally { setImporting(false); }
  }

  const providerOptions = useMemo(() =>
    Array.from(new Set(entries.map(e => e.provider))).sort().map(p => ({ value: p, label: p })),
    [entries]
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return entries.filter(e =>
      (selectedProviders.length === 0 || selectedProviders.includes(e.provider)) &&
      matchCtx(e, ctxFilter) &&
      matchPrice(e, priceFilter) &&
      (!onlyConfigured || e.isConfigured) &&
      (!kindFilter || entryKind(e) === kindFilter) &&
      (!q || e.id.toLowerCase().includes(q) || e.name?.toLowerCase().includes(q))
    );
  }, [entries, search, selectedProviders, ctxFilter, priceFilter, onlyConfigured, kindFilter]);

  useEffect(() => { setPage(1); }, [search, selectedProviders, ctxFilter, priceFilter, onlyConfigured, kindFilter]);

  function toggleSort(col: SortCol) {
    if (sortCol === col) setSortDir(d => d === 'asc' ? 'desc' : 'asc');
    else { setSortCol(col); setSortDir('asc'); }
    setPage(1);
  }

  const sorted = useMemo(() => {
    const dir = sortDir === 'asc' ? 1 : -1;
    return [...filtered].sort((a, b) => {
      switch (sortCol) {
        case 'model':    return dir * a.id.localeCompare(b.id);
        case 'provider': return dir * a.provider.localeCompare(b.provider);
        case 'context':  return dir * (a.contextWindow - b.contextWindow);
        case 'input':    return dir * ((a.pricing?.inputPer1kTokens ?? Infinity) - (b.pricing?.inputPer1kTokens ?? Infinity) || 0);
        case 'output':   return dir * ((a.pricing?.outputPer1kTokens ?? Infinity) - (b.pricing?.outputPer1kTokens ?? Infinity) || 0);
      }
    });
  }, [filtered, sortCol, sortDir]);

  const totalPages = Math.max(1, Math.ceil(sorted.length / PAGE_SIZE));
  const paginated = sorted.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const startIdx = (page - 1) * PAGE_SIZE + 1;
  const endIdx = Math.min(page * PAGE_SIZE, sorted.length);
  const pageSelectable = paginated.filter(selectable);
  const pageIds = pageSelectable.map(e => e.id);
  const pageAllSelected = isPageSelected(pageIds);

  const hasReset = selectedProviders.length > 0 || ctxFilter !== 'all' || priceFilter !== 'all' || onlyConfigured || kindFilter || search.trim();
  function resetFilters() {
    setSelectedProviders([]); setCtxFilter('all'); setPriceFilter('all');
    setOnlyConfigured(false); setKindFilter(''); setSearch('');
  }

  if (!canRead) {
    return (
      <>
        <div className="page-header">
          <h1>{t('models.discovery.title')}</h1>
          <p>{t('models.discovery.subtitle')}</p>
        </div>
        <div className="page-body">
          <div className="empty-state"><ShieldOff size={40} /><p>{t('models.page.noPermission')}</p></div>
        </div>
      </>
    );
  }

  return (
    <>
      <div className="page-header">
        <button
          className="btn-icon"
          onClick={() => navigate(connectionId ? `/dashboard/connections/${encodeURIComponent(connectionId)}` : '/dashboard/models')}
          style={{ marginBottom: 16, display: 'inline-flex', padding: 4, width: 'fit-content' }}
        >
          <ArrowLeft size={16} />
          <span style={{ marginLeft: 6, fontSize: '0.8rem', fontWeight: 500 }}>{connectionId ? t('models.discovery.import.backToConnections') : t('models.discovery.backToModels')}</span>
        </button>
        {connectionId ? (
          <>
            <h1>{t('models.discovery.import.importTitle', { label: connection?.label ?? connectionId })}</h1>
            <p>{connection ? t('models.discovery.import.importSubtitle', { provider: connection.providerId }) : ''}</p>
          </>
        ) : (
          <>
            <h1>{t('models.discovery.title')}</h1>
            <p>{t('models.discovery.subtitle')}</p>
          </>
        )}
      </div>
      <div className="page-body">
        {notice && (
          <div role={notice.ok ? 'status' : 'alert'} className={notice.ok ? 'notice-info' : 'form-error'} style={{ marginBottom: 16 }}>
            {notice.text}
            {!notice.ok && reauthorizeLink && <> {reauthorizeLink}</>}
            {notice.ok && <> <Link to={`/dashboard/connections/${encodeURIComponent(connectionId ?? '')}`}>{t('models.discovery.import.goToModels')}</Link></>}
          </div>
        )}
        {connectionId && !canImport && !loading && !error && <p style={{ color: 'var(--text-muted)', fontSize: '0.85rem', marginBottom: 16 }}>{t('models.discovery.import.readOnly')}</p>}
        {connectionId && !loading && !error && !connection && <div className="form-error" role="alert" style={{ marginBottom: 16 }}>{t('models.discovery.import.connectionNotFound')}</div>}

        {/* Filters */}
        {!nothingProposed && !error && (<div className="card" style={{ padding: '16px 24px', marginBottom: 20, display: 'flex', flexDirection: 'column', gap: 14 }}>

          {/* Row 1: search + provider */}
          <div style={{ display: 'flex', gap: 16, alignItems: 'flex-end' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, flex: 1, maxWidth: 300 }}>
              <FilterLabel>{t('models.discovery.filters.search')}</FilterLabel>
              <div style={{ position: 'relative' }}>
                <Search size={13} style={{ position: 'absolute', left: 9, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)', pointerEvents: 'none' }} />
                <input
                  value={search}
                  onChange={e => setSearch(e.target.value)}
                  placeholder={t('models.discovery.filters.searchPlaceholder')}
                  className="form-input"
                  style={{ paddingLeft: 28, paddingRight: search ? 28 : 10, width: '100%', boxSizing: 'border-box' }}
                />
                {search && (
                  <button onClick={() => setSearch('')} style={{ position: 'absolute', right: 7, top: '50%', transform: 'translateY(-50%)', background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', padding: 0, display: 'flex' }}>
                    <X size={13} />
                  </button>
                )}
              </div>
            </div>

            {!connectionId && <div style={{ display: 'flex', flexDirection: 'column', gap: 6, flex: 1, maxWidth: 320 }}>
              <FilterLabel>{t('models.discovery.filters.provider')}</FilterLabel>
              <MultiSelect
                options={providerOptions}
                value={selectedProviders}
                onChange={setSelectedProviders}
                placeholder={t('models.discovery.filters.allProviders')}
              />
            </div>}

            {!loading && !error && (
              <span style={{ fontSize: '0.8rem', color: 'var(--text-muted)', whiteSpace: 'nowrap', marginLeft: 'auto', paddingBottom: 8 }}>
                {filtered.length === entries.length
                  ? t('models.discovery.count', { count: entries.length })
                  : t('models.discovery.filteredCount', { filtered: filtered.length, count: entries.length })}
              </span>
            )}
          </div>

          {/* Divider */}
          <div style={{ borderTop: '1px solid var(--border)' }} />

          {/* Row 2: toggle filters */}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 20, alignItems: 'flex-end' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <FilterLabel>{t('models.discovery.filters.context')}</FilterLabel>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                {(['all', 'small', 'medium', 'large', 'xl'] as CtxFilter[]).map(f => (
                  <button key={f} className={`btn btn-sm ${ctxFilter === f ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setCtxFilter(f)}>
                    {t(`models.discovery.filters.ctxOptions.${f}`)}
                  </button>
                ))}
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <FilterLabel>{t('models.discovery.filters.pricePer1M')}</FilterLabel>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                {(['all', 'free', 'low', 'mid', 'high'] as PriceFilter[]).map(f => (
                  <button key={f} className={`btn btn-sm ${priceFilter === f ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setPriceFilter(f)}>
                    {t(`models.discovery.filters.priceOptions.${f}`)}
                  </button>
                ))}
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <FilterLabel>{t('models.discovery.filters.show')}</FilterLabel>
              <div style={{ display: 'flex', gap: 5 }}>
                <button className={`btn btn-sm ${onlyConfigured ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setOnlyConfigured(v => !v)}>
                  {connectionId ? t('models.discovery.import.present') : t('models.discovery.filters.configured')}
                </button>
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxWidth: '100%' }}>
              <FilterLabel>{t('models.form.kind.label')}</FilterLabel>
              <SegmentedChoice
                label={t('models.form.kind.label')}
                options={[{ key: '' as const, label: t('models.table.filters.allKinds') }, ...MODEL_KINDS.map(k => ({ key: k, label: t(`models.table.kind.${k}`) }))]}
                value={kindFilter}
                onChange={setKindFilter}
              />
            </div>

            {hasReset && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <FilterLabel>&nbsp;</FilterLabel>
                <button className="btn btn-sm btn-secondary" onClick={resetFilters}>{t('models.discovery.filters.resetFilters')}</button>
              </div>
            )}
          </div>
        </div>)}

        {loading ? (
          <div className="loading-center"><div className="spinner" /></div>
        ) : error ? (
          <div className="empty-state"><p style={{ color: 'var(--error)' }}>{t('models.discovery.loadFailed', { error })}</p>
            {reauthorizeLink && <div style={{ marginTop: 8 }}>{reauthorizeLink}</div>}
          </div>
        ) : nothingProposed ? (
          <EmptyState
            icon={<Globe size={36} style={{ color: 'var(--text-muted)', opacity: 0.5 }} />}
            title={t('models.discovery.empty.noneTitle')}
            description={connectionId ? t('models.discovery.empty.noneProviderDesc') : t('models.discovery.empty.noneDesc')}
            actions={connectionId && can('model:write') && <Link to={`/dashboard/models/new?connection=${encodeURIComponent(connectionId)}&from=connection`} className="btn btn-primary">{t('connections.tree.addModel')}</Link>}
          />
        ) : filtered.length === 0 ? (
          <div className="empty-state">
            <Search size={36} style={{ color: 'var(--text-muted)', opacity: 0.5 }} />
            <p>{t('models.discovery.empty.noMatches')}</p>
            <button type="button" className="btn btn-secondary" onClick={resetFilters} style={{ marginTop: 8 }}>{t('models.discovery.filters.resetFilters')}</button>
          </div>
        ) : (
          <>
            {canImport && selected.size > 0 && (
              <div role="toolbar" aria-label={t('models.discovery.import.selected', { count: selected.size })} style={{
                display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 12, padding: '8px 12px',
                background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 8,
              }}>
                <span style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', marginRight: 'auto' }}>
                  {t('models.discovery.import.selected', { count: selected.size })}
                </span>
                <span style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>{t('models.discovery.import.importAs')}</span>
                <SegmentedChoice
                  label={t('models.discovery.import.importAs')}
                  options={[{ key: '' as const, label: t('models.discovery.import.asCatalog') }, ...MODEL_KINDS.map(k => ({ key: k, label: t(`models.table.kind.${k}`) }))]}
                  value={importKind}
                  onChange={setImportKind}
                  disabled={importing}
                />
                <Toggle checked={enableNow} onChange={setEnableNow} disabled={importing} label={t('models.discovery.import.enableNow')} />
                <button className="btn btn-sm" disabled={importing} onClick={() => void doImport()}>
                  <Download size={14} /> {importing ? t('models.discovery.import.importing') : t('models.discovery.import.importSelected')}
                </button>
                <button className="btn btn-sm btn-secondary" disabled={importing} onClick={clearSelected}>
                  <X size={14} /> {t('models.discovery.import.clearSelection')}
                </button>
              </div>
            )}
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    {canImport && (
                      <th style={{ width: 32 }}>
                        <input type="checkbox" aria-label={t('models.discovery.import.selectPage')} checked={pageAllSelected} disabled={pageSelectable.length === 0} onChange={() => togglePage(pageIds)} />
                      </th>
                    )}
                    {([
                      { col: 'model' as SortCol, label: t('models.discovery.columns.model') },
                      { col: 'provider' as SortCol, label: t('models.discovery.columns.provider') },
                      { col: 'context' as SortCol, label: t('models.discovery.columns.context') },
                      { col: 'input' as SortCol, label: t('models.discovery.columns.input') },
                      { col: 'output' as SortCol, label: t('models.discovery.columns.output') },
                    ]).map(({ col, label }) => {
                      const active = sortCol === col;
                      const Icon = active ? (sortDir === 'asc' ? ChevronUp : ChevronDown) : ChevronsUpDown;
                      return (
                        <th key={col} onClick={() => toggleSort(col)} style={{ cursor: 'pointer', userSelect: 'none', whiteSpace: 'nowrap' }}>
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                            {label}
                            <Icon size={13} style={{ opacity: active ? 1 : 0.4, color: active ? 'var(--accent)' : undefined }} />
                          </span>
                        </th>
                      );
                    })}
                    {(!connectionId || canImport) && <th></th>}
                  </tr>
                </thead>
                <tbody>
                  {paginated.map(e => (
                    <tr
                      key={`${e.provider}/${e.id}`}
                      style={connectionId && !canImport ? undefined : { cursor: 'pointer' }}
                      onClick={() => connectionId ? canImport && selectable(e) && toggleRow(e.id) : navigate(`/dashboard/models/new?provider=${encodeURIComponent(e.provider)}&modelId=${encodeURIComponent(e.id)}`, { state: { catalogEntry: e } })}
                    >
                      {canImport && (
                        <td onClick={ev => ev.stopPropagation()}>
                          <input type="checkbox" aria-label={t('models.discovery.import.selectRow', { id: e.id })} checked={selected.has(e.id)} disabled={!selectable(e)} onChange={() => toggleRow(e.id)} />
                        </td>
                      )}
                      <td>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            <span className="mono" style={{ fontSize: '0.85rem', fontWeight: 500 }}>{e.id}</span>
                            {e.isConfigured && (
                              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: '0.68rem', fontWeight: 600, padding: '1px 6px', borderRadius: 8, background: 'rgba(34,197,94,0.1)', color: '#22c55e', whiteSpace: 'nowrap' }}>
                                <Check size={9} strokeWidth={3} /> {connectionId ? t('models.discovery.import.present') : t('models.discovery.badges.configured')}
                              </span>
                            )}
                            {entryKind(e) !== 'chat' && (
                              <span className="badge badge-neutral">{t(`models.table.kind.${entryKind(e)}`)}</span>
                            )}
                            {e.local && (
                              <span title={t('models.discovery.badges.runsLocally')} style={{ color: 'var(--text-muted)', display: 'inline-flex', alignItems: 'center' }}>
                                <HardDrive size={11} />
                              </span>
                            )}
                          </div>
                          {e.name && e.name !== e.id && (
                            <span style={{ fontSize: '0.73rem', color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 380 }} title={e.name}>
                              {e.name}
                            </span>
                          )}
                        </div>
                      </td>
                      <td><span className={`badge badge-${e.provider}`}>{e.provider}</span></td>
                      <td style={{ whiteSpace: 'nowrap' }}>{e.contextWindow > 0 ? fmtCtx(e.contextWindow) : '—'}</td>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        {priceCell(e, e.pricing?.inputPer1kTokens)}
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        {priceCell(e, e.pricing?.outputPer1kTokens)}
                      </td>
                      {(!connectionId || canImport) && <td onClick={ev => ev.stopPropagation()}>
                        <button
                          className={`btn btn-sm${e.isConfigured ? ' btn-secondary' : ''}`}
                          onClick={() => navigate(`/dashboard/models/new?provider=${encodeURIComponent(e.provider)}&modelId=${encodeURIComponent(e.id)}${connQs}`, { state: { catalogEntry: e } })}
                          style={{ whiteSpace: 'nowrap', display: 'inline-flex', alignItems: 'center', gap: 4 }}
                        >
                          <Globe size={12} /> {e.isConfigured ? t('models.discovery.addAgain') : t('models.discovery.add')}
                        </button>
                      </td>}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {totalPages > 1 && (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 10, marginTop: 16 }}>
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ padding: '4px 10px', display: 'flex', alignItems: 'center', gap: 4, fontSize: '0.8rem' }}
                  disabled={page === 1}
                  onClick={() => setPage(p => p - 1)}
                >
                  <ChevronLeft size={14} /> {t('models.discovery.pagination.prev')}
                </button>
                <span style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                  {t('models.discovery.pagination.range', { start: startIdx, end: endIdx, count: filtered.length })}
                </span>
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ padding: '4px 10px', display: 'flex', alignItems: 'center', gap: 4, fontSize: '0.8rem' }}
                  disabled={page === totalPages}
                  onClick={() => setPage(p => p + 1)}
                >
                  {t('models.discovery.pagination.next')} <ChevronRight size={14} />
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </>
  );
}
