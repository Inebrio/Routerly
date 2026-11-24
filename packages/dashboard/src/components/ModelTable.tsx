import { useEffect, useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Trash2, Edit2, Copy, Server, Search, X, Power, PowerOff, FlaskConical, ShieldCheck, Plus } from 'lucide-react';
import { isModelRoutable, listedPrice, CAPABILITY_KEYS, normalizeCapabilities, MODEL_KINDS, type ModelKind, type ModelTestResult, type ModelUsage } from '@routerly/shared';
import {
  deleteModels, getModelUsages, runModelConformance, setModelsEnabled, testModels, testConnectionModels, importCatalogModels, type Model,
} from '../api';
import { useRowSelection } from '../hooks/useRowSelection';
import { ConfirmDialog } from './ConfirmDialog';
import { Pagination } from './Pagination';
import { EmptyState } from './EmptyState';
import { RowAction } from './RowAction';
import { SortableTh, type SortDir } from './SortableTh';
import { useRowLink } from '../hooks/useRowLink';
import { SearchableSelect } from './SearchableSelect';
import { modelStatus, kindOf, isUsableKind, MODEL_STATUS_BADGE, type ModelStatus } from '../utils/models';
import { useProviderLabels } from '../hooks/useProviderLabels';

/** A model the provider offers that is not added yet (provider page only). Prices and context come from the catalog when it knows the model. */
export interface OfferedRow {
  id: string;
  kind: ModelKind;
  inCatalog: boolean;
  input?: number;
  output?: number;
  context?: number;
}

export type StatusFilter = ModelStatus | 'offered';
export const STATUS_FILTERS: StatusFilter[] = ['enabled', 'disabled', 'new', 'unavailable', 'orphan', 'offered'];

/** A chat model with at least one capability nobody declared (decision models have none to declare). */
function hasUndeclaredCapabilities(m: Model): boolean {
  const caps = normalizeCapabilities(m.capabilities as Parameters<typeof normalizeCapabilities>[0]) ?? {};
  if (caps.decision) return false;
  return CAPABILITY_KEYS.some(k => k !== 'decision' && caps[k] === undefined);
}

// Filter semantics differ from the display status: `new` matches every isNew model, `unavailable` any unavailable one,
// `enabled` the routable ones.
function matchesStatus(m: Model, f: StatusFilter): boolean {
  switch (f) {
    case 'new': return m.isNew === true;
    case 'unavailable': return !!m.unavailable;
    case 'orphan': return m.orphan === true;
    case 'disabled': return m.enabled === false && !m.isNew && !m.unavailable && !m.orphan;
    case 'enabled': return isModelRoutable(m);
    case 'offered': return false;
  }
}

type Row = { key: string; id: string; kind: ModelKind; model?: Model; offered?: OfferedRow };
type SortKey = 'id' | 'kind' | 'provider' | 'input' | 'output' | 'cache' | 'context';
type TestState = 'loading' | ModelTestResult;
type Confirm = { message: string; onConfirm: () => void; confirmLabel?: string; body?: ReactNode } | null;

const PAGE_SIZE = 20;
const numOrInfinity = (v: number | null | undefined) => v ?? Infinity;
// 0 is a valid (free) price; only a missing value gets the dash.
/** A model id breaks only after the connection prefix ("conn/" then the model name), never inside a name. */
const NOWRAP: CSSProperties = { whiteSpace: 'nowrap' };
const wrapId = (id: string) => { const i = id.lastIndexOf('/') + 1; return i ? <><span style={NOWRAP}>{id.slice(0, i)}</span><wbr /><span style={NOWRAP}>{id.slice(i)}</span></> : <span style={NOWRAP}>{id}</span>; };
const price = (v: number | null | undefined) => (v != null ? `$${v}` : <span className="text-muted">—</span>);

interface Props {
  models: Model[];
  /** Models the provider offers and the user has not added (provider page). */
  offered?: OfferedRow[];
  /** Connection the offered rows belong to: needed to test and add them. */
  connectionId?: string;
  /** Global list: adds the provider and endpoint columns. */
  showProvider?: boolean;
  /** Extra filters of the page (provider, connection), shown before the table's own. */
  toolbarExtra?: ReactNode;
  /** Models before the page's own filters (provider, connection): the title reads "X of Y" against it. Defaults to the rows given. */
  totalCount?: number;
  statusFilter: StatusFilter | '';
  onStatusFilter: (v: StatusFilter | '') => void;
  canWrite: boolean;
  /** Names of the routers that use a model (shown on unavailable rows); undefined without router access. */
  usedBy?: (m: Model) => string | undefined;
  /** Where the edit form returns to; omitted for the global list. */
  from?: { connectionId?: string };
  loading?: boolean;
  /** Text under the empty state; defaults to the models one. */
  onModelsChange: (fn: (ms: Model[]) => Model[]) => void;
  /** Called after rows were added from the offered list: the page reloads its models. */
  onAdded?: () => void;
  onError: (message: string) => void;
}

/**
 * Table of models, shared by the Models page and the provider page (ROUT-862): sortable columns, filters, search, paging,
 * row selection and the bulk bar (enable, disable, test, conformance check, remove, add). Every action is a visible button.
 */
export function ModelTable({
  models, offered = [], connectionId, showProvider = false, toolbarExtra, totalCount, statusFilter, onStatusFilter, canWrite, usedBy,
  from, loading = false, onModelsChange, onAdded, onError,
}: Props) {
  const { t } = useTranslation();
  const providerLabel = useProviderLabels();
  const { selected, toggle, clear, isPageSelected, togglePage } = useRowSelection();
  const [search, setSearch] = useState('');
  const [kindFilter, setKindFilter] = useState<ModelKind | ''>('');
  const [capFilter, setCapFilter] = useState('');
  const [sortKey, setSortKey] = useState<SortKey | ''>('');
  const [sortDir, setSortDir] = useState<SortDir>('asc');
  const [page, setPage] = useState(1);
  const [tests, setTests] = useState<Record<string, TestState>>({});
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [checking, setChecking] = useState<Record<string, boolean>>({});

  const rows = useMemo<Row[]>(() => [
    ...models.map(m => ({ key: m.id, id: m.id, kind: kindOf(m), model: m })),
    ...offered.map(o => ({ key: `offered:${o.id}`, id: o.id, kind: o.kind, offered: o })),
  ], [models, offered]);

  const kindsPresent = useMemo(() => MODEL_KINDS.filter(k => rows.some(r => r.kind === k)), [rows]);
  const hasOffered = offered.length > 0;

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter(r => {
      if (kindFilter && r.kind !== kindFilter) return false;
      if (capFilter === 'undeclared' && !(r.model && hasUndeclaredCapabilities(r.model))) return false;
      if (statusFilter === 'offered' ? !r.offered : statusFilter && (!r.model || !matchesStatus(r.model, statusFilter))) return false;
      if (!q) return true;
      return r.id.toLowerCase().includes(q) || (r.model?.provider ?? '').toLowerCase().includes(q) || (r.model?.endpoint ?? '').toLowerCase().includes(q);
    });
  }, [rows, search, kindFilter, capFilter, statusFilter]);

  const sorted = useMemo(() => {
    const val = (r: Row, k: SortKey): number | string => {
      const m = r.model;
      switch (k) {
        case 'id': return r.id;
        case 'kind': return r.kind;
        // One Provider column: provider, then endpoint (the endpoint is shown under the provider badge).
        case 'provider': return `${m?.provider ?? ''} ${m?.endpoint ?? ''}`;
        case 'input': return numOrInfinity(m ? m.cost.inputPerMillion : r.offered?.input);
        case 'output': return numOrInfinity(m ? m.cost.outputPerMillion : r.offered?.output);
        case 'cache': return numOrInfinity(m?.cost.cachePerMillion);
        case 'context': return numOrInfinity(m ? m.contextWindow : r.offered?.context);
      }
    };
    return [...filtered].sort((a, b) => {
      // Default order: what a router can use first, then by id.
      if (!sortKey) {
        const ua = isUsableKind(a.kind) ? 0 : 1, ub = isUsableKind(b.kind) ? 0 : 1;
        return ua - ub || a.id.localeCompare(b.id);
      }
      const x = val(a, sortKey), y = val(b, sortKey);
      const cmp = typeof x === 'string' && typeof y === 'string' ? x.localeCompare(y) : (x as number) - (y as number);
      return sortDir === 'asc' ? cmp : -cmp;
    });
  }, [filtered, sortKey, sortDir]);

  useEffect(() => { setPage(1); clear(); }, [search, kindFilter, capFilter, statusFilter]);
  const totalPages = Math.max(1, Math.ceil(sorted.length / PAGE_SIZE));
  useEffect(() => { if (page > totalPages) setPage(Math.max(1, totalPages)); }, [page, totalPages]);
  const paginated = sorted.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const pageKeys = paginated.map(r => r.key);

  // "Enable all new" acts on what the filters show: new = added by sync, still disabled, not unavailable.
  const newIds = useMemo(() => filtered.filter(r => r.model && modelStatus(r.model) === 'new').map(r => r.id), [filtered]);
  const selectedRows = rows.filter(r => selected.has(r.key));
  const selModels = selectedRows.filter(r => r.model);
  const selOffered = selectedRows.filter(r => r.offered);

  function handleSort(k: SortKey) {
    if (k === sortKey) setSortDir(d => (d === 'asc' ? 'desc' : 'asc'));
    else { setSortKey(k); setSortDir('asc'); }
  }
  const th = (label: string, k: SortKey) => <SortableTh label={label} active={k === sortKey} dir={sortDir} onSort={() => handleSort(k)} />;

  const fail = (e: unknown, fallback: string) => onError(e instanceof Error ? e.message : fallback);

  async function applyEnabled(ids: string[], enabled: boolean) {
    if (ids.length === 0) return;
    setBusy(true); onError(''); setNotice('');
    try {
      const { models: updated } = await setModelsEnabled(ids, enabled);
      const byId = new Map(updated.map(u => [u.id, u]));
      onModelsChange(ms => ms.map(m => byId.get(m.id) ?? m));
      clear();
    } catch (e) { fail(e, t('models.page.state.failed')); } finally { setBusy(false); }
  }

  // Tests the given rows: models by id, offered ones by upstream id. Results land in the "last test" column.
  /** `notTestable`: selected rows of a kind no router can use, left out of the run but counted in the summary. */
  async function runTests(targets: Row[], notTestable = 0) {
    const mine = targets.filter(r => r.model && !r.model.orphan);
    const offeredRows = targets.filter(r => r.offered);
    if (mine.length + offeredRows.length === 0) {
      if (notTestable > 0) setNotice(t('models.table.bulk.testDone', { ok: 0, failed: 0, skipped: notTestable }));
      return;
    }
    setBusy(true); onError('');
    setTests(s => ({ ...s, ...Object.fromEntries([...mine, ...offeredRows].map(r => [r.key, 'loading' as const])) }));
    const done: Record<string, ModelTestResult> = {};
    const [a, b] = await Promise.all([
      mine.length ? testModels(mine.map(r => r.id)) : Promise.resolve([]),
      offeredRows.length && connectionId ? testConnectionModels(connectionId, offeredRows.map(r => r.id)) : Promise.resolve([]),
    ]);
    for (const r of a) done[r.id] = r;
    for (const r of b) done[`offered:${r.upstreamId}`] = r;
    setTests(s => ({ ...s, ...done }));
    setBusy(false);
    if (targets.length + notTestable > 1) {
      const res = Object.values(done);
      const ok = res.filter(r => r.ok).length, skipped = res.filter(r => r.code === 'not_testable').length;
      setNotice(t('models.table.bulk.testDone', { ok, failed: res.length - ok - skipped, skipped: skipped + notTestable }));
    }
  }

  async function runConformanceFor(targets: Row[]) {
    const chats = targets.filter(r => r.model && !r.model.orphan && (r.kind === 'chat' || r.kind === 'unknown'));
    if (chats.length === 0) { setNotice(t('models.table.bulk.verifyNone')); return; }
    setBusy(true); onError(''); setNotice('');
    setChecking(c => ({ ...c, ...Object.fromEntries(chats.map(r => [r.id, true])) }));
    let ok = 0; const failed: string[] = [];
    const queue = [...chats];
    await Promise.all(Array.from({ length: Math.min(2, queue.length) }, async () => {
      for (let r = queue.shift(); r; r = queue.shift()) {
        try {
          const result = await runModelConformance(r.id);
          onModelsChange(ms => ms.map(x => (x.id === r.id ? { ...x, conformance: result } : x)));
          ok++;
        } catch (e) { failed.push(`${r.id}: ${e instanceof Error ? e.message : String(e)}`); }
        setChecking(c => ({ ...c, [r.id]: false }));
      }
    }));
    setBusy(false);
    setNotice(t('models.table.bulk.verifyDone', { ok, failed: failed.length }) + (failed.length ? ` ${failed.slice(0, 3).join('; ')}` : ''));
  }

  /** First confirmation already given. When a model is in use, a second dialog lists every use (names link to them) and one more confirmation removes the models from there and deletes them, all or nothing. */
  async function removeModels(targets: Row[]) {
    const ids = targets.map(r => r.id);
    setBusy(true); onError(''); setNotice('');
    let usages: ModelUsage[];
    try { usages = await getModelUsages(ids); } catch (e) { setBusy(false); fail(e, t('models.table.remove.failed')); return; }
    setBusy(false);
    if (usages.length === 0) { void runRemove(ids, false); return; }
    const inUse = [...new Set(usages.map(u => u.modelId))];
    setConfirm({
      message: ids.length === 1 ? t('models.table.remove.inUseOne', { id: ids[0] }) : t('models.table.remove.inUseMany', { count: inUse.length, total: ids.length }),
      confirmLabel: t('models.table.remove.cascadeConfirm'),
      body: <UsageList usages={usages} showModel={ids.length > 1} />,
      onConfirm: () => { setConfirm(null); void runRemove(ids, true); },
    });
  }

  async function runRemove(ids: string[], cascade: boolean) {
    setBusy(true);
    try {
      const res = await deleteModels(ids, cascade);
      const gone = new Set(res.deleted);
      onModelsChange(ms => ms.filter(m => !gone.has(m.id)));
      clear();
      setNotice(cascade ? t('models.table.remove.doneCascade', { count: gone.size, uses: res.detached.length }) : t('models.table.remove.done', { count: gone.size }));
    } catch (e) { fail(e, t('models.table.remove.failed')); } finally { setBusy(false); }
  }

  async function addOffered(targets: Row[]) {
    const withCatalog = targets.filter(r => r.offered?.inCatalog && isUsableKind(r.kind));
    if (!connectionId || withCatalog.length === 0) return;
    setBusy(true); onError(''); setNotice('');
    try {
      const res = await importCatalogModels(connectionId, withCatalog.map(r => r.id), true);
      clear();
      setNotice(t('models.table.bulk.addDone', { added: res.added.length, skipped: res.skipped.length }));
      onAdded?.();
    } catch (e) { fail(e, t('models.table.bulk.addFailed')); } finally { setBusy(false); }
  }

  function ask(message: string, fn: () => void) { setConfirm({ message, onConfirm: () => { setConfirm(null); fn(); } }); }

  const conn = from?.connectionId ? `&connection=${encodeURIComponent(from.connectionId)}` : '';
  const fromQ = from ? `?from=connection${conn}` : '';

  function testCell(key: string) {
    const r = tests[key];
    if (!r) return <span className="text-muted">—</span>;
    if (r === 'loading') return <span className="spinner" role="status" aria-label={t('models.page.actions.test')} />;
    const color = r.ok ? 'var(--success)' : r.code === 'not_testable' ? 'var(--text-muted)' : 'var(--danger)';
    const text = r.ok ? t('models.table.test.ok', { ms: r.latencyMs }) : t(`models.table.test.code.${r.code ?? 'upstream_error'}`, { kind: r.kind ? t(`models.table.kind.${r.kind}`) : '' });
    return (
      <div className="badge-stack">
        <span style={{ color, fontSize: '0.78rem' }}>{r.ok ? '✓ ' : ''}{text}</span>
        {!r.ok && r.code !== 'not_testable' && r.detail && <span className="notice-detail" title={r.detail}>{r.detail.slice(0, 80)}</span>}
      </div>
    );
  }

  function conformanceCell(m: Model) {
    if (checking[m.id]) return <span style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>{t('models.page.conformance.running')}</span>;
    const c = m.conformance;
    if (!c) return <span style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }} title={t('models.page.conformance.notRun')}>{t('models.page.conformance.unverified')}</span>;
    const failedCases = c.cases.filter(x => x.status === 'fail').map(x => x.id).join(', ');
    return (
      <span style={{ fontSize: '0.7rem', color: c.status === 'conformant' ? 'var(--success)' : 'var(--warning)' }}
        title={failedCases ? t('models.page.conformance.failedCases', { cases: failedCases }) : undefined}>
        {t(`models.page.conformance.${c.status}`, { date: new Date(c.verifiedAt).toLocaleDateString() })}
      </span>
    );
  }

  const btn = 'btn btn-sm btn-secondary';
  const rowLink = useRowLink();
  const label = (action: string, id: string) => `${action} ${id}`;
  const colSpan = 9 + (showProvider ? 1 : 0);
  const unusableNote = (r: Row) => t('models.table.unusable', { kind: t(`models.table.kind.${r.kind}`) });

  const filtersStyle: CSSProperties = { height: 32, fontSize: '0.85rem', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--text)', outline: 'none', width: 200 };

  return (
    <>
      <div className="toolbar">
        <span className="toolbar-title">
          {filtered.length !== (totalCount ?? rows.length)
            ? t('models.page.toolbar.filteredCount', { filtered: filtered.length, count: totalCount ?? rows.length })
            : t('models.page.toolbar.count', { count: rows.length })}
        </span>
        <div className="toolbar-actions">
          {toolbarExtra}
          <SearchableSelect
            options={[{ value: '', label: t('models.page.filters.allStatuses') }, ...STATUS_FILTERS.filter(s => s !== 'offered' || hasOffered).map(s => ({ value: s, label: t(`models.page.status.${s}`) }))]}
            value={statusFilter}
            onChange={v => onStatusFilter(v as StatusFilter | '')}
            placeholder={t('models.page.filters.allStatuses')}
            style={{ width: 170 }}
          />
          <SearchableSelect
            options={[{ value: '', label: t('models.table.filters.allKinds') }, ...kindsPresent.map(k => ({ value: k, label: t(`models.table.kind.${k}`) }))]}
            value={kindFilter}
            onChange={v => setKindFilter(v as ModelKind | '')}
            placeholder={t('models.table.filters.allKinds')}
            style={{ width: 160 }}
          />
          <SearchableSelect
            options={[{ value: '', label: t('models.page.filters.allCapabilities') }, { value: 'undeclared', label: t('models.page.filters.undeclaredCapabilities') }]}
            value={capFilter}
            onChange={setCapFilter}
            placeholder={t('models.page.filters.allCapabilities')}
            style={{ width: 180 }}
          />
          <div style={{ position: 'relative' }}>
            <Search size={14} style={{ position: 'absolute', left: 9, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)', pointerEvents: 'none' }} />
            <input
              value={search}
              onChange={e => setSearch(e.target.value)}
              aria-label={t('models.page.filters.searchPlaceholder')}
              placeholder={t('models.page.filters.searchPlaceholder')}
              style={{ ...filtersStyle, paddingLeft: 28, paddingRight: search ? 28 : 10 }}
            />
            {search && (
              <button type="button" aria-label={t('models.page.state.dismiss')} onClick={() => setSearch('')} style={{ position: 'absolute', right: 7, top: '50%', transform: 'translateY(-50%)', background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', padding: 0, display: 'flex', alignItems: 'center' }}>
                <X size={13} />
              </button>
            )}
          </div>
          {canWrite && newIds.length > 0 && (
            <button type="button" className="btn" disabled={busy} onClick={() => void applyEnabled(newIds, true)}>
              <Power size={16} /> {t('models.page.state.enableAllNew', { count: newIds.length })}
            </button>
          )}
        </div>
      </div>
      {notice && <div role="status" className="notice-info" style={{ marginBottom: 12 }}>{notice}</div>}
      {selected.size > 0 && (
        <div role="toolbar" aria-label={t('models.page.state.bulkBar')} style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 12, padding: '8px 12px', background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 8 }}>
          <span style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', marginRight: 'auto' }}>
            {t('models.page.state.selected', { count: selected.size })}
            {selOffered.some(r => !r.offered?.inCatalog && isUsableKind(r.kind)) && <span className="text-muted"> · {t('models.table.bulk.formOnly')}</span>}
          </span>
          {canWrite && (
            <>
              <button type="button" className="btn btn-sm" disabled={busy || selModels.length === 0} onClick={() => void applyEnabled(selModels.map(r => r.id), true)}><Power size={14} /> {t('models.page.state.enable')}</button>
              <button type="button" className={btn} disabled={busy || selModels.length === 0} onClick={() => void applyEnabled(selModels.map(r => r.id), false)}><PowerOff size={14} /> {t('models.page.state.disable')}</button>
            </>
          )}
          {(
            <button type="button" className={btn} disabled={busy} onClick={() => { const usable = selectedRows.filter(r => isUsableKind(r.kind)); void runTests(usable, selectedRows.length - usable.length); }}><FlaskConical size={14} /> {t('models.table.bulk.test')}</button>
          )}
          {canWrite && selModels.length > 0 && (
            <button type="button" className={btn} disabled={busy} onClick={() => ask(t('models.table.bulk.verifyConfirm', { count: selModels.filter(r => r.kind === 'chat' || r.kind === 'unknown').length }), () => void runConformanceFor(selModels))}><ShieldCheck size={14} /> {t('models.table.bulk.verify')}</button>
          )}
          {canWrite && selOffered.some(r => r.offered?.inCatalog && isUsableKind(r.kind)) && (
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void addOffered(selOffered)}><Plus size={14} /> {t('models.table.bulk.add')}</button>
          )}
          {canWrite && selModels.length > 0 && (
            <button type="button" className="btn btn-sm btn-danger" disabled={busy} onClick={() => ask(t('models.table.bulk.removeConfirm', { count: selModels.length }), () => void removeModels(selModels))}><Trash2 size={14} /> {t('models.page.actions.remove')}</button>
          )}
          <button type="button" className={btn} disabled={busy} onClick={() => clear()}><X size={14} /> {t('models.page.state.clear')}</button>
        </div>
      )}
      {loading ? (
        <div className="loading-center"><div className="spinner" /></div>
      ) : rows.length === 0 ? (
        <EmptyState icon={<Server size={40} />} title={t('models.page.empty.noModels')} />
      ) : sorted.length === 0 ? (
        <EmptyState icon={<Search size={40} />} title={t('models.page.empty.noMatches')} />
      ) : (
        <>
          <div className="table-wrap" style={{ overflowX: 'auto' }}>
            <table className="table-compact">
              <thead>
                <tr>
                  <th style={{ width: 32 }}>
                    <input type="checkbox" aria-label={t('models.page.state.selectPage')} checked={isPageSelected(pageKeys)} onChange={() => togglePage(pageKeys)} />
                  </th>
                  {th(t('models.page.columns.id'), 'id')}
                  {th(t('models.table.columns.kind'), 'kind')}
                  {showProvider && th(t('models.page.columns.provider'), 'provider')}
                  <th style={{ whiteSpace: 'nowrap' }}>{t('models.page.columns.status')}</th>
                  {th(t('models.page.columns.input'), 'input')}
                  {th(t('models.page.columns.output'), 'output')}
                  {th(t('models.page.columns.cache'), 'cache')}
                  {th(t('models.page.columns.context'), 'context')}
                  <th>{t('models.page.columns.conformance')}</th>
                  <th>{t('models.table.columns.lastTest')}</th>
                  <th><span className="sr-only">{t('models.table.columns.actions')}</span></th>
                </tr>
              </thead>
              <tbody>
                {paginated.map(r => {
                  const m = r.model;
                  const o = r.offered;
                  const usable = isUsableKind(r.kind);
                  const st = m ? modelStatus(m) : undefined;
                  const href = m && !m.orphan ? `/dashboard/models/${encodeURIComponent(m.id)}${fromQ}` : undefined;
                  return (
                    // Row click opens the model as in Routers and Users; clicks on the row's own controls keep their action.
                    <tr key={r.key} {...rowLink(href)}>
                      <td><input type="checkbox" aria-label={t('models.page.state.selectRow', { id: r.id })} checked={selected.has(r.key)} onChange={() => toggle(r.key)} /></td>
                      <td>
                        {href ? <Link to={href} className="mono">{wrapId(m!.id)}</Link> : <span className="mono">{wrapId(r.id)}</span>}
                      </td>
                      <td><span className={`badge ${usable ? 'badge-neutral' : 'badge-warning'}`}>{t(`models.table.kind.${r.kind}`)}</span></td>
                      {showProvider && <td>{m && (
                        <div style={{ display: 'grid', gap: 2, justifyItems: 'start' }}>
                          <span className={`badge badge-${m.provider}`}>{providerLabel(m.provider)}</span>
                          {m.endpoint && <span className="mono" title={m.endpoint} style={{ maxWidth: 110, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: '0.72rem', color: 'var(--text-muted)' }}>{m.endpoint}</span>}
                        </div>
                      )}</td>}
                      <td>
                        <div className="badge-stack">
                          {m && st ? (
                            <>
                              <span className={`badge ${MODEL_STATUS_BADGE[st]}`} title={st === 'unavailable' ? usedBy?.(m) : st === 'orphan' ? t('models.page.status.orphanHint') : undefined}>
                                {t(`models.page.status.${st}`)}
                              </span>
                              {st === 'unavailable' && m.unavailable && <span className="badge-note">{m.unavailable === 'unsupported_kind' ? unusableNote(r) : t(`models.page.status.reason.${m.unavailable}`)}</span>}
                              {m.isNew && m.enabled === false && m.unavailable && <span className="badge badge-completion">{t('models.page.status.new')}</span>}
                            </>
                          ) : (
                            <>
                              <span className={`badge ${usable ? 'badge-neutral' : 'badge-error'}`}>{usable ? t('models.page.status.offered') : t('models.table.unusableBadge')}</span>
                              <span className="badge-note">{usable ? (o?.inCatalog ? t('models.table.offeredNote') : t('models.table.notInCatalog')) : unusableNote(r)}</span>
                            </>
                          )}
                        </div>
                      </td>
                      <td>{m ? price(listedPrice(m, m.cost.inputPerMillion)) : price(o?.input)}</td>
                      <td>{m ? price(listedPrice(m, m.cost.outputPerMillion)) : price(o?.output)}</td>
                      <td>{m ? price(m.cost.cachePerMillion) : <span className="text-muted">—</span>}</td>
                      <td>{(m ? m.contextWindow : o?.context) ? `${((m ? m.contextWindow! : o!.context!) / 1000).toFixed(0)}k` : <span className="text-muted">—</span>}</td>
                      <td>{m && !m.orphan && (r.kind === 'chat' || r.kind === 'unknown') ? conformanceCell(m) : <span className="text-muted">—</span>}</td>
                      <td>{usable && !m?.orphan ? testCell(r.key) : <span className="text-muted">—</span>}</td>
                      <td style={{ textAlign: 'right' }}>
                        <div className="tree-actions" aria-label={r.id}>
                          {usable && !m?.orphan && (
                            <RowAction disabled={busy || tests[r.key] === 'loading'} onClick={() => void runTests([r])} label={t('models.page.actions.test')} name={label(t('models.page.actions.test'), r.id)} icon={<FlaskConical size={14} />} />
                          )}
                          {canWrite && href && (
                            <RowAction to={href} label={t('models.page.actions.edit')} name={label(t('models.page.actions.edit'), r.id)} icon={<Edit2 size={14} />} />
                          )}
                          {canWrite && m && !m.orphan && (
                            <>
                              <RowAction disabled={busy} onClick={() => void applyEnabled([m.id], m.enabled === false)} label={m.enabled === false ? t('models.page.state.enableRow') : t('models.page.state.disableRow')} name={label(m.enabled === false ? t('models.page.state.enableRow') : t('models.page.state.disableRow'), r.id)} icon={m.enabled === false ? <Power size={14} /> : <PowerOff size={14} />} />
                              {usable && (r.kind === 'chat' || r.kind === 'unknown') && (
                                <RowAction disabled={busy || checking[m.id]} onClick={() => void runConformanceFor([r])} label={t('models.page.actions.verify')} name={label(t('models.page.actions.verify'), r.id)} icon={<ShieldCheck size={14} />} />
                              )}
                            </>
                          )}
                          {canWrite && m && !m.orphan && (
                            <RowAction to={`/dashboard/models/new?clone=${encodeURIComponent(m.id)}${from ? `&from=connection${conn}` : ''}`} label={t('models.page.actions.clone')} name={label(t('models.page.actions.clone'), r.id)} icon={<Copy size={14} />} />
                          )}
                          {canWrite && m && (
                            <RowAction danger disabled={busy} onClick={() => ask(t('models.page.deleteConfirm', { id: m.id }), () => void removeModels([r]))} label={t('models.page.actions.remove')} name={label(t('models.page.actions.remove'), r.id)} icon={<Trash2 size={14} />} />
                          )}
                          {canWrite && o && usable && connectionId && (
                            o.inCatalog
                              ? <RowAction disabled={busy} onClick={() => void addOffered([r])} label={t('models.table.bulk.add')} name={label(t('models.table.bulk.add'), r.id)} icon={<Plus size={14} />} />
                              : <RowAction to={`/dashboard/models/new?connection=${encodeURIComponent(connectionId)}&modelId=${encodeURIComponent(r.id)}&from=connection`} label={t('models.table.addFromForm')} name={label(t('models.table.addFromForm'), r.id)} icon={<Plus size={14} />} />
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
                {paginated.length === 0 && <tr><td colSpan={colSpan}>{t('models.page.empty.noMatches')}</td></tr>}
              </tbody>
            </table>
          </div>
          <Pagination page={page} totalPages={totalPages} onPage={setPage} total={t('models.page.pagination.total', { count: sorted.length })} />
        </>
      )}
      {confirm && <ConfirmDialog message={confirm.message} confirmLabel={confirm.confirmLabel} onConfirm={confirm.onConfirm} onCancel={() => setConfirm(null)}>{confirm.body}</ConfirmDialog>}
    </>
  );
}

const USAGE_HREF: Record<ModelUsage['type'], (id: string) => string> = {
  router: id => `/dashboard/routers/${encodeURIComponent(id)}`,
  orchestrator: id => `/dashboard/routers/${encodeURIComponent(id)}`,
  passthrough: id => `/dashboard/routers/${encodeURIComponent(id)}`,
  profile: id => `/dashboard/routers/profiles/${encodeURIComponent(id)}`,
  experiment: id => `/dashboard/experiments/${encodeURIComponent(id)}`,
};

/** Where the models about to be deleted are used: type, then the name as a link (opens in a new tab, the dialog stays). */
function UsageList({ usages, showModel }: { usages: ModelUsage[]; showModel: boolean }) {
  const { t } = useTranslation();
  return (
    <>
      <ul style={{ margin: 0, paddingInlineStart: 18, maxHeight: 240, overflowY: 'auto' }}>
        {usages.map(u => (
          <li key={`${u.modelId}:${u.type}:${u.id}`} style={{ marginBottom: 4 }}>
            {showModel && <><code>{u.modelId}</code>{' — '}</>}
            {t(`models.table.remove.type.${u.type}`)}{' '}
            <Link to={USAGE_HREF[u.type](u.id)} className="inline-link" target="_blank" rel="noopener">{u.name}</Link>
          </li>
        ))}
      </ul>
      <p className="text-muted" style={{ marginTop: 12, marginBottom: 0, fontSize: '0.85rem' }}>{t('models.table.remove.cascadeHint')}</p>
    </>
  );
}
