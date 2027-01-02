import { mergeCacheTotals } from '@routerly/shared';
import { useEffect, useState, useMemo, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { useSearchParams } from 'react-router-dom';
import { Star, ChevronUp, ChevronDown, ChevronsUpDown } from 'lucide-react';
import { AUXILIARY_KINDS, CALL_TYPES, REQUEST_TYPES, type AuxiliaryFilter, type CallType, requestTypeLabel, type RequestType } from '@routerly/shared';
import { useAuth } from '../AuthContext.js';
import { getUsage, getRouters, getModels, getExperiments, type UsageStats, type Router, type Model, type MaskedExperiment } from '../api';
import { MultiSelect } from '../components/MultiSelect';
import { CallsList, type ExperimentNames } from '../components/CallsList';
import { UsageCallDrawer } from '../components/UsageCallBody';
import { UsageRequestDrawer } from '../components/UsageRequestDrawer';
import { Pagination } from '../components/Pagination';
import { DateRangePicker, PRESETS, RECENT_PRESETS, parseStoredRange, type DateRange } from '../components/DateRangePicker';
import { UsageBreakdownSection, type BreakdownView } from '../components/UsageBreakdownSection';
import { QuotaConsumptionSection } from '../components/QuotaConsumptionSection';
import { CacheQuotaSection } from '../components/CacheQuotaSection';
import { CostCard, SavingsCard, TokensCard, savingsSeriesData, type SavingsMetric } from '../components/savings';
import { useFilterState } from '../hooks/useFilterState';
import { tokenLabel } from '../utils/tokenLabel';
import { useProviderLabels } from '../hooks/useProviderLabels';
import { isCaptureMode } from '../utils/captureMode';
import { formatUsd4 } from '../utils/traceUtils';
import { CostValue } from '../components/CostValue';

type ModelSortKey = 'rank' | 'model' | 'provider' | 'calls' | 'errors' | 'successRate'
  | 'avgLatency' | 'p95Latency' | 'inputTokens' | 'outputTokens' | 'costPer1k' | 'cost';

/** Rows the model ranking shows before it has to be expanded. */
const MODEL_ROWS_PER_PAGE = 10;
type SortDir = 'asc' | 'desc';

function SortIcon({ col, sortKey, sortDir }: { col: ModelSortKey; sortKey: ModelSortKey; sortDir: SortDir }) {
  if (col !== sortKey) return <ChevronsUpDown size={13} style={{ opacity: 0.35, marginLeft: 4, flexShrink: 0 }} />;
  return sortDir === 'asc'
    ? <ChevronUp size={13} style={{ marginLeft: 4, flexShrink: 0, color: 'var(--accent)' }} />
    : <ChevronDown size={13} style={{ marginLeft: 4, flexShrink: 0, color: 'var(--accent)' }} />;
}

function FilterLabel({ children }: { children: React.ReactNode }) {
  return (
    <span style={{ fontSize: '0.68rem', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--text-muted)' }}>
      {children}
    </span>
  );
}

function fmtCost(n: number): string {
  if (n === 0) return '$0';
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(n < 1 ? 3 : 2)}`;
}

/** Who made the call: the client, or Routerly on its own behalf (routing, guardrail, experiment judge, compaction, rewrite). */
function callerFilterLabel(t: TFunction, key: 'all' | 'mcp' | CallType): string {
  return t(`usage.page.caller.${key}`);
}
/** The window the page opens on, taken from the presets so label and dates agree. */
const THIS_MONTH = PRESETS.find(p => p.label === 'This month');
const ALL_TIME: DateRange = { from: '', to: '', label: 'All time' };

// ── Main page ─────────────────────────────────────────────────────────────────

export function UsagePage() {
  const { t } = useTranslation();
  const providerLabel = useProviderLabels();
  const { can } = useAuth();
  const canReport = can('report:read');
  const [searchParams, setSearchParams] = useSearchParams();
  const [listRefresh, setListRefresh] = useState(0);
  const [stats, setStats]               = useState<UsageStats | null>(null);
  const [routers, setRouters]         = useState<Router[]>([]);
  const [experiments, setExperiments] = useState<MaskedExperiment[]>([]);
  const [allModels, setAllModels]       = useState<Model[]>([]);
  // "This month" is the default, and it has to arrive as a real range: an empty
  // one used to be filled in on mount, which overwrote a stored "All time" on
  // every reload and lost the filter the user had picked.
  const [dateRange, setDateRange]       = useFilterState<DateRange>({ key: 'usage-filters-dateRange', defaultValue: THIS_MONTH?.range() ?? ALL_TIME, deserialize: parseStoredRange });
  const [routerIds, setRouterIds]     = useFilterState<string[]>({ key: 'usage-filters-routerIds', defaultValue: [] });
  const [modelIds, setModelIds]         = useFilterState<string[]>({ key: 'usage-filters-modelIds', defaultValue: [] });
  const [tokenIds, setTokenIds]         = useFilterState<string[]>({ key: 'usage-filters-tokenIds', defaultValue: [] });
  const [experimentIds, setExperimentIds] = useFilterState<string[]>({ key: 'usage-filters-experimentIds', defaultValue: [] });
  const [callTypeFilter, setCallTypeFilter] = useFilterState<'all' | 'mcp' | CallType>({ key: 'usage-filters-callType', defaultValue: 'all' });
  // MCP calls are activity, not model calls: the usage statistics never see them, so that filter only narrows the Calls list.
  const apiCallType = callTypeFilter === 'mcp' ? 'all' : callTypeFilter;
  const [requestTypeFilter, setRequestTypeFilter] = useFilterState<'all' | RequestType>({ key: 'usage-filters-requestType', defaultValue: 'all' });
  const [auxiliaryFilter, setAuxiliaryFilter] = useFilterState<AuxiliaryFilter>({ key: 'usage-filters-auxiliary', defaultValue: 'all' });
  const [statusFilter, setStatusFilter]     = useFilterState<'all' | '429' | '400' | '503' | 'unknown'>({ key: 'usage-filters-http-status', defaultValue: 'all' });
  const [outcomeFilter, setOutcomeFilter]   = useFilterState<'all' | 'success' | 'error' | 'blocked'>({ key: 'usage-filters-outcome', defaultValue: 'all' });
  // Calls that moved their conversation to another model and rewrote its cached context (ROUT-1108).
  const [cacheSwitchFilter, setCacheSwitchFilter] = useFilterState<'all' | 'switch'>({ key: 'usage-filters-cacheSwitch', defaultValue: 'all' });
  const [sessionId, setSessionId]     = useFilterState<string>({ key: 'usage-filters-sessionId', defaultValue: '' });
  const [endUserId, setEndUserId]     = useFilterState<string>({ key: 'usage-filters-endUserId', defaultValue: '' });
  const [tagFilter, setTagFilter]     = useFilterState<string>({ key: 'usage-filters-tag', defaultValue: '' });
  // The savings layer rides a fetch of its own: the counterfactual is expensive
  // and the record table polls every 2s, so it follows the filters and nothing
  // else (T209).
  const [savingsStats, setSavingsStats] = useState<UsageStats | null>(null);
  const [savingsMetric, setSavingsMetric] = useFilterState<SavingsMetric>({ key: 'usage-filters-savingsMetric', defaultValue: 'cost' });
  const [loading, setLoading]           = useState(true);
  const [fetchError, setFetchError]     = useState<string | null>(null);
  const [lastUpdated, setLastUpdated]   = useState<Date | null>(null);
  const [pollInterval, setPollInterval] = useFilterState<number>({ key: 'usage-filters-pollInterval', defaultValue: 2_000 });
  // Live mode and the poll interval are two halves of one choice, so they are
  // remembered together: restoring one without the other showed "30s" selected
  // while the page was really polling every 2s.
  const [liveMode, setLiveMode]         = useFilterState<boolean>({ key: 'usage-filters-liveMode', defaultValue: true });
  const [refreshing, setRefreshing]     = useState(false);
  const [breakdownView, setBreakdownView] = useFilterState<BreakdownView>({ key: 'usage-filters-breakdownView', defaultValue: 'model' });
  const [breakdownCompare, setBreakdownCompare] = useFilterState<boolean>({ key: 'usage-filters-breakdownCompare', defaultValue: false });
  const [modelSortKey, setModelSortKey] = useFilterState<ModelSortKey>({ key: 'usage-filters-modelSortKey', defaultValue: 'rank' });
  const [modelSortDir, setModelSortDir] = useFilterState<SortDir>({ key: 'usage-filters-modelSortDir', defaultValue: 'asc' });
  // A gateway with many models makes this ranking longer than the page: it opens
  // on the head of the current sort and expands on demand.
  const [modelPage, setModelPage] = useState(1);
  // Deep link from a router (?router=<id>): applied once, then dropped from the URL
  // so the filter lives in the usual stored state.
  const linkedRouter = searchParams.get('router');
  // The call open in the side panel (ROUT-991). Opening pushes a history entry, so the browser Back closes it too.
  const openCall = searchParams.get('call');
  // The recap of a request (ROUT-992) shares the panel: a call opened from it takes its place, closing closes both.
  const openRequest = searchParams.get('request');
  const setOpenCall = useCallback((id: string | null): void => {
    setSearchParams(prev => { if (id) prev.set('call', id); else { prev.delete('call'); prev.delete('request'); } return prev; }, { replace: true });
  }, [setSearchParams]);
  useEffect(() => {
    if (!linkedRouter) return;
    setRouterIds([linkedRouter]);
    setSearchParams(prev => { prev.delete('router'); return prev; }, { replace: true });
  }, [linkedRouter]);

  const POLL_OPTIONS: { label: string; value: number }[] = [
    { label: t('usage.page.poll.off'), value: 0 },
    { label: t('usage.page.poll.5s'),  value: 5_000 },
    { label: t('usage.page.poll.15s'), value: 15_000 },
    { label: t('usage.page.poll.30s'), value: 30_000 },
    { label: t('usage.page.poll.1m'),  value: 60_000 },
    { label: t('usage.page.poll.5m'),  value: 300_000 },
  ];

  const handleToggleLive = useCallback(() => {
    setLiveMode(prev => {
      const next = !prev;
      setPollInterval(next ? 2_000 : 30_000);
      return next;
    });
  }, [setPollInterval]);

  // A relative preset stored yesterday still says "This month" but holds
  // yesterday's dates: re-apply it so the label and the window agree again.
  // Anything else the user picked, custom range or All time, is left alone.
  useEffect(() => {
    const today = new Date().toISOString().slice(0, 10);
    if (RECENT_PRESETS.some(p => p.label === dateRange.label)) return;
    if (!dateRange.to || dateRange.to.slice(0, 10) >= today) return;
    const preset = PRESETS.find(p => p.label === dateRange.label);
    if (preset) setDateRange(preset.range());
  }, []);

  useEffect(() => {
    if (can('router:read')) getRouters().then(setRouters).catch(console.error);
    // ponytail: fetch stable model list once for filter options so the dropdown
    // does not collapse when a model filter is active (server-filtered records
    // would otherwise shrink the option list)
    if (can('model:read')) getModels().then(setAllModels).catch(console.error);
    if (can('experiments:read')) getExperiments().then(setExperiments).catch(console.error);
  }, []);

  const fetchStats = useCallback((): Promise<void> => {
    if (!canReport) return Promise.resolve();
    let from = dateRange.from || undefined;
    let to = dateRange.to || undefined;
    const recentPreset = RECENT_PRESETS.find(p => p.label === dateRange.label);
    if (recentPreset) {
      const fresh = recentPreset.range();
      from = fresh.from;
      to = fresh.to;
    }
    const period = from || to ? 'custom' : 'all';
    return getUsage(period, undefined, from, to, 1, 1, {
      routerIds,
      modelIds,
      tokenIds,
      experimentIds,
      callType: apiCallType,
      requestType: requestTypeFilter,
      auxiliary: auxiliaryFilter,
      outcome: outcomeFilter,
      status: statusFilter,
      cacheSwitch: cacheSwitchFilter === 'switch',
      sessionId: sessionId.trim(),
      endUserId: endUserId.trim(),
      tag: tagFilter.trim(),
      cacheQuota: true,
    })
      .then(data => {
        setStats(data);
        setLastUpdated(new Date());
        setFetchError(null);
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        setFetchError(msg);
        console.error('Failed to load usage stats:', msg);
      });
  }, [dateRange, routerIds, modelIds, tokenIds, experimentIds, callTypeFilter, requestTypeFilter, auxiliaryFilter, outcomeFilter, statusFilter, cacheSwitchFilter, sessionId, endUserId, tagFilter]);

  // Window of the quota consumption section: a recent preset is re-read on every fetch, as above.
  const resolveWindow = useCallback(() => {
    const recentPreset = RECENT_PRESETS.find(p => p.label === dateRange.label);
    const range = recentPreset ? recentPreset.range() : dateRange;
    return { ...(range.from ? { from: range.from } : {}), ...(range.to ? { to: range.to } : {}) };
  }, [dateRange]);
  // A new key on every filter change and manual refresh: the section reloads with them.
  const [quotaRefresh, setQuotaRefresh] = useState(0);
  useEffect(() => { setQuotaRefresh(n => n + 1); }, [dateRange, routerIds, tokenIds, experimentIds, listRefresh]);

  const handleRefreshNow = useCallback(() => {
    setListRefresh(n => n + 1);
    setRefreshing(true);
    fetchStats().finally(() => setRefreshing(false));
  }, [fetchStats]);

  // Back to the first ranking page only when the filters change (fetchStats is
  // rebuilt on every filter change), never on a live refresh.
  useEffect(() => { setModelPage(1); }, [fetchStats]);

  useEffect(() => {
    setLoading(true);
    fetchStats().finally(() => setLoading(false));
    if (pollInterval === 0) return;
    const id = setInterval(fetchStats, pollInterval);
    return () => clearInterval(id);
  }, [fetchStats, pollInterval]);

  // Savings over the same window and the same filters, one page of records asked
  // for because only the aggregates are read here (T209).
  useEffect(() => {
    if (!canReport) return;
    let from = dateRange.from || undefined;
    let to = dateRange.to || undefined;
    const recentPreset = RECENT_PRESETS.find(p => p.label === dateRange.label);
    if (recentPreset) {
      const fresh = recentPreset.range();
      from = fresh.from;
      to = fresh.to;
    }
    const period = from || to ? 'custom' : 'all';
    getUsage(period, undefined, from, to, 1, 1, {
      routerIds,
      modelIds,
      tokenIds,
      experimentIds,
      callType: apiCallType,
      requestType: requestTypeFilter,
      auxiliary: auxiliaryFilter,
      outcome: outcomeFilter,
      status: statusFilter,
      cacheSwitch: cacheSwitchFilter === 'switch',
      sessionId: sessionId.trim(),
      endUserId: endUserId.trim(),
      tag: tagFilter.trim(),
      series: true,
      savings: true,
    })
      .then(setSavingsStats)
      .catch(() => setSavingsStats(null));
  }, [dateRange, routerIds, modelIds, tokenIds, experimentIds, callTypeFilter, requestTypeFilter, auxiliaryFilter, outcomeFilter, statusFilter, cacheSwitchFilter, sessionId, endUserId, tagFilter]);

  const savingsData = useMemo(() => savingsSeriesData(savingsStats?.series), [savingsStats]);

  // Both type filters are built from what the window actually holds (T210): the
  // static lists offered nine buttons where the traffic had two, and a filter
  // whose every button but one returns nothing is noise. A filter still renders
  // while it is set, otherwise picking the only value would hide the way back.
  const callerOptions = useMemo(
    () => CALL_TYPES.filter(t => (stats?.byCallType?.[t] ?? 0) > 0),
    [stats],
  );
  const requestTypeOptions = useMemo(
    () => REQUEST_TYPES.filter(t => (stats?.byRequestType?.[t] ?? 0) > 0),
    [stats],
  );

  const auxiliaryOptions = useMemo(
    () => AUXILIARY_KINDS.filter(k => (stats?.byAuxiliary?.[k] ?? 0) > 0 || auxiliaryFilter === k),
    [stats, auxiliaryFilter],
  );
  const auxiliaryCount = AUXILIARY_KINDS.reduce((sum, k) => sum + (stats?.byAuxiliary?.[k] ?? 0), 0);

  // ponytail: model options sourced from getModels() (stable, unfiltered) so
  // the dropdown does not shrink when a model filter is active
  const deletedModelIds = useMemo(() => stats?.deletedModelIds ?? [], [stats]);
  const modelOptions = useMemo(
    () => [
      ...allModels.map(m => ({ value: m.id, label: m.id })),
      ...deletedModelIds.filter(id => !allModels.some(m => m.id === id)).map(id => ({ value: id, label: `${id} (${t('usage.page.table.deleted')})` })),
    ],
    [allModels, deletedModelIds, t],
  );

  const routerOptions = useMemo(
    () => routers.map(p => ({ value: p.id, label: p.name })),
    [routers],
  );

  // Tokens are named per client, so filtering by one answers "what is this caller
  // doing" without the caller sending anything. Scoped to the selected routers
  // when there are any, otherwise the list is every token the gateway knows.
  const tokenOptions = useMemo(() => {
    const scope = routerIds.length > 0 ? routers.filter(p => routerIds.includes(p.id)) : routers;
    return scope.flatMap(p =>
      (p.tokens ?? []).map(t => ({
        value: t.id,
        label: routerIds.length === 1 ? tokenLabel(t) : `${p.name} / ${tokenLabel(t)}`,
      })),
    );
  }, [routers, routerIds]);

  // Experiments run on their own tokens (ROUT-1021): picking one isolates its calls and totals. A deleted experiment
  // with calls in the window (deletedExperimentIds) is listed in words with a short id to tell several apart; an id kept in
  // the stored filter and known nowhere else stays listed by id, so the filter can still be removed.
  const experimentOptions = useMemo(() => {
    // Same permission as the list of experiments: without experiments:read the filter is not offered at all.
    const deleted = can('experiments:read') ? stats?.deletedExperimentIds ?? [] : [];
    const known = experiments.map(e => ({ value: e.id, label: e.name }));
    const gone = deleted.filter(id => !experiments.some(e => e.id === id)).map(id => ({ value: id, label: `${t('usage.detail.experiment.deleted')} · ${id.slice(0, 8)}` }));
    const stored = experimentIds.filter(id => !experiments.some(e => e.id === id) && !deleted.includes(id)).map(id => ({ value: id, label: id }));
    return [...known, ...gone, ...stored];
  }, [experiments, experimentIds, stats, t, can]);


  const hasActiveFilters = routerIds.length > 0 || modelIds.length > 0 || tokenIds.length > 0 || experimentIds.length > 0 || callTypeFilter !== 'all' || requestTypeFilter !== 'all' || auxiliaryFilter !== 'all' || outcomeFilter !== 'all' || statusFilter !== 'all' || cacheSwitchFilter !== 'all' || sessionId !== '' || endUserId !== '' || tagFilter !== '';
  const hasReset = hasActiveFilters;
  // Names for the badge of the Calls list: variant name, else its router's name; none at all without experiments:read.
  const experimentNames = useMemo<ExperimentNames | undefined>(() => !can('experiments:read') ? undefined : Object.fromEntries(experiments.map(e => [e.id, {
    name: e.name, variants: Object.fromEntries((e.variants ?? []).map(v => [v.id, v.name ?? routers.find(r => r.id === v.routerId)?.name ?? v.id])),
  }])), [experiments, routers, can]);
  const routerNames = useMemo(() => Object.fromEntries(routers.map(r => [r.id, r.name])), [routers]);

  function handleModelSort(key: ModelSortKey) {
    if (key === modelSortKey) setModelSortDir(d => d === 'asc' ? 'desc' : 'asc');
    else { setModelSortKey(key); setModelSortDir('asc'); }
    setModelPage(1);
  }

  // Token sum of a model row: n/d when every call lacked a count, "+N n/d" when only some did (ROUT-663).
  const modelTokens = (n: number | undefined, v: { calls: number; unknownTokenCalls?: number }) => {
    const u = v.unknownTokenCalls ?? 0;
    const label = t('usage.record.sections.tokensUnknown');
    return u === 0 ? (n ?? 0).toLocaleString() : u >= v.calls ? label : `${(n ?? 0).toLocaleString()} (+${u} ${label})`;
  };

  // Compute stable rank (cost-performance) over the full byModel set once.
  // rank metric = costPer1k / successRate; lower = better. Missing data → last.
  const rankedRows = useMemo(() => {
    if (!stats) return [];
    const entries = Object.entries(stats.byModel).map(([modelId, v]) => {
      const totalTok = (v.inputTokens ?? 0) + (v.outputTokens ?? 0);
      const successRate = v.calls > 0 ? v.success / v.calls : 0;
      // A subscription call has no per-use price: a cost per 1k over a part of the calls would be false, so no figure and no cost/performance star.
      // A cost over all calls divided by tokens of only the measured ones would overstate the price: no figure when some counts are unknown.
      const costPer1k = totalTok > 0 && !v.unknownTokenCalls && !v.unknownCostCalls && !v.subscriptionCalls && v.cost != null ? (v.cost * 1000) / totalTok : Infinity;
      // metric: lower is better; Infinity for zero-success or zero-token models
      const metric = successRate > 0 && totalTok > 0 ? costPer1k / successRate : Infinity;
      // ponytail: authoritative source first; split fallback only for slash-ids
      const provider: string = allModels.find(m => m.id === modelId)?.provider
        ?? (modelId.includes('/') ? (modelId.split('/')[0] ?? modelId) : modelId);
      return { modelId, v, totalTok, successRate, costPer1k, metric, provider };
    });
    // Stable sort by metric to assign rank (ties share the same rank)
    const sorted = [...entries].sort((a, b) => a.metric - b.metric);
    let rank = 1;
    sorted.forEach((row, i) => {
      if (i > 0 && row.metric !== sorted[i - 1]!.metric) rank = i + 1;
      (row as typeof row & { rank: number }).rank = row.metric === Infinity ? Infinity : rank;
    });
    return entries.map(row => ({
      ...row,
      rank: (row as typeof row & { rank: number }).rank,
    }));
  }, [stats, allModels]);

  // The summary carries no token totals, but the per-model breakdown does, and it
  // covers exactly the same filtered window: adding it up is the whole widget.
  const tokenTotals = useMemo(() => {
    const rows = Object.values(stats?.byModel ?? {});
    return {
      input: rows.reduce((sum, v) => sum + (v.inputTokens ?? 0), 0),
      output: rows.reduce((sum, v) => sum + (v.outputTokens ?? 0), 0),
      cache: mergeCacheTotals(rows),
      unknownCalls: stats?.summary.unknownTokenCalls ?? 0,
    };
  }, [stats]);

  // Best = rank 1 (lowest metric among finite ranks)
  const bestModelId = useMemo(() => {
    const best = rankedRows.find(r => r.rank === 1);
    return best?.modelId ?? null;
  }, [rankedRows]);

  const sortedModelRows = useMemo(() => {
    return [...rankedRows].sort((a, b) => {
      // missing/Infinity values always sink to bottom regardless of direction
      const sentinel = (v: number) => v === Infinity || isNaN(v) ? Infinity : v;
      const strOrLast = (s: string) => s;
      // A cost that is not known sinks like a missing value; a subscription-only model is worth 0, beside the free ones.
      const costKey = (r: typeof a) => r.v.cost == null ? Infinity : r.v.cost;
      let cmp = 0;
      switch (modelSortKey) {
        case 'rank':         cmp = sentinel(a.rank) - sentinel(b.rank); break;
        case 'model':        cmp = strOrLast(a.modelId).localeCompare(strOrLast(b.modelId)); break;
        case 'provider':     cmp = a.provider.localeCompare(b.provider); break;
        case 'calls':        cmp = a.v.calls - b.v.calls; break;
        case 'errors':       cmp = a.v.errors - b.v.errors; break;
        case 'successRate':  cmp = a.successRate - b.successRate; break;
        case 'avgLatency':   cmp = a.v.avgLatencyMs - b.v.avgLatencyMs; break;
        case 'p95Latency':   cmp = a.v.p95LatencyMs - b.v.p95LatencyMs; break;
        case 'inputTokens':  cmp = a.v.inputTokens - b.v.inputTokens; break;
        case 'outputTokens': cmp = a.v.outputTokens - b.v.outputTokens; break;
        case 'costPer1k':    cmp = sentinel(a.costPer1k) - sentinel(b.costPer1k); break;
        case 'cost':         cmp = costKey(a) - costKey(b); break;
      }
      // For numeric sentinels: Infinity rows always sink to bottom
      if (modelSortKey !== 'model' && modelSortKey !== 'provider') {
        const aInf = sentinel(
          modelSortKey === 'rank' ? a.rank :
          modelSortKey === 'costPer1k' ? a.costPer1k :
          modelSortKey === 'cost' ? costKey(a) : 0
        ) === Infinity;
        const bInf = sentinel(
          modelSortKey === 'rank' ? b.rank :
          modelSortKey === 'costPer1k' ? b.costPer1k :
          modelSortKey === 'cost' ? costKey(b) : 0
        ) === Infinity;
        if (aInf && bInf) return 0;
        if (aInf) return 1;
        if (bInf) return -1;
      }
      return modelSortDir === 'asc' ? cmp : -cmp;
    });
  }, [rankedRows, modelSortKey, modelSortDir]);

  if (!canReport) {
    return <div style={{ padding: 40, textAlign: 'center', color: 'var(--text-muted)' }}>{t('overview.noPermission')}</div>;
  }

  return (
    <>
      <div className="page-header" style={{ paddingBottom: 0 }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap' }}>
          <div>
            <h1 style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              {t('usage.page.title')}
              {liveMode && (
                <span style={{
                  display: 'inline-flex', alignItems: 'center', gap: 5,
                  fontSize: '0.72rem', fontWeight: 700, letterSpacing: '0.04em',
                  padding: '3px 10px', borderRadius: 99,
                  background: 'rgba(239,68,68,0.12)',
                  color: '#ef4444',
                  border: '1px solid rgba(239,68,68,0.35)',
                  animation: 'live-pulse 2s ease-in-out infinite',
                }}>
                  <span style={{ width: 6, height: 6, borderRadius: '50%', background: '#ef4444', display: 'inline-block' }} />
                  LIVE
                </span>
              )}
            </h1>
            <p style={{ margin: 0 }}>
              {t('usage.page.subtitle')}
              {lastUpdated && (
                <span style={{ fontSize: '0.82rem', color: 'var(--text-muted)', marginLeft: 8 }}>
                  {/* Fixed placeholder while capturing documentation screenshots: the real
                      clock is wall-clock derived and differs between two runs of the same
                      commit. See ../utils/captureMode. */}
                  {t('usage.page.updatedAt', { time: isCaptureMode() ? '12:00:00 PM' : lastUpdated.toLocaleTimeString() })}
                </span>
              )}
            </p>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0, paddingTop: 4 }}>
            {POLL_OPTIONS.map(o => (
              <button
                key={o.value}
                className={`btn btn-sm ${!liveMode && pollInterval === o.value ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => { setLiveMode(false); setPollInterval(o.value); }}
                  >
                {o.label}
              </button>
            ))}
            {<button
              className={`btn btn-sm ${liveMode ? 'btn-primary' : 'btn-secondary'}`}
              onClick={handleToggleLive}
              style={{
                marginLeft: 4,
                ...(liveMode ? { background: '#ef4444', borderColor: '#ef4444', color: 'white' } : {}),
              }}
              title={liveMode ? t('usage.page.liveButtonTitle.disable') : t('usage.page.liveButtonTitle.enable')}
            >
              {t('usage.page.liveButton')}
            </button>}
            <button
              className="btn btn-sm btn-secondary"
              onClick={handleRefreshNow}
              disabled={refreshing}
              title={t('usage.page.refreshNowTitle')}
              style={{ marginLeft: 4 }}
            >
              {refreshing ? '…' : t('usage.page.refreshNow')}
            </button>
          </div>
        </div>
      </div>
      <div className="page-body" style={{ paddingTop: 24 }}>
        {/* Filters */}
        <div className="card" style={{ padding: '14px 18px', marginBottom: 20, position: 'relative', zIndex: 10 }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'flex-end' }}>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <FilterLabel>{t('usage.page.filters.period')}</FilterLabel>
              <DateRangePicker value={dateRange} onChange={setDateRange} />
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 5, minWidth: 200 }}>
              <FilterLabel>{t('usage.page.filters.router')}</FilterLabel>
              <MultiSelect
                options={routerOptions}
                value={routerIds}
                onChange={setRouterIds}
                placeholder={t('usage.page.filters.allRouters')}
              />
            </div>

{<>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5, minWidth: 200 }}>
              <FilterLabel>{t('usage.page.filters.model')}</FilterLabel>
              <MultiSelect
                options={modelOptions}
                value={modelIds}
                onChange={setModelIds}
                placeholder={t('usage.page.filters.allModels')}
              />
            </div>

</>}

            {(tokenOptions.length > 1 || tokenIds.length > 0) && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5, minWidth: 200 }}>
                <FilterLabel>{t('usage.page.filters.token')}</FilterLabel>
                <MultiSelect
                  options={tokenOptions}
                  value={tokenIds}
                  onChange={setTokenIds}
                  placeholder={t('usage.page.filters.allTokens')}
                />
              </div>
            )}

            {(experimentOptions.length > 0 || experimentIds.length > 0) && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5, minWidth: 200 }}>
                <FilterLabel>{t('usage.page.filters.experiment')}</FilterLabel>
                <MultiSelect
                  options={experimentOptions}
                  value={experimentIds}
                  onChange={setExperimentIds}
                  placeholder={t('usage.page.filters.allExperiments')}
                />
              </div>
            )}

{<>
            {(callerOptions.length > 1 || callTypeFilter !== 'all' || can('mcpgw:read')) && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                <FilterLabel>{t('usage.page.filters.caller')}</FilterLabel>
                <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                  {(['all', ...callerOptions, ...(can('mcpgw:read') || callTypeFilter === 'mcp' ? ['mcp' as const] : [])] as const).map(f => (
                    <button key={f} className={`btn btn-sm ${callTypeFilter === f ? 'btn-primary' : 'btn-secondary'}`}
                      onClick={() => setCallTypeFilter(f)}>
                      {callerFilterLabel(t, f)}
                      {f !== 'all' && f !== 'mcp' && <span style={{ opacity: 0.6, marginLeft: 5 }}>{stats?.byCallType?.[f] ?? 0}</span>}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {(requestTypeOptions.length > 1 || requestTypeFilter !== 'all') && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                <FilterLabel>{t('usage.page.filters.type')}</FilterLabel>
                <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                  {(['all', ...requestTypeOptions] as const).map(f => (
                    <button key={f} className={`btn btn-sm ${requestTypeFilter === f ? 'btn-primary' : 'btn-secondary'}`}
                      onClick={() => setRequestTypeFilter(f)}>
                      {f === 'all' ? t('usage.page.filters.all') : requestTypeLabel(f)}
                      {f !== 'all' && <span style={{ opacity: 0.6, marginLeft: 5 }}>{stats?.byRequestType?.[f] ?? 0}</span>}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {(auxiliaryCount > 0 || auxiliaryFilter !== 'all') && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }} data-testid="auxiliary-filter">
                <FilterLabel>{t('usage.page.filters.accessory')}</FilterLabel>
                <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                  {(['all', 'exclude', 'only', ...auxiliaryOptions] as const).map(f => (
                    <button key={f} className={`btn btn-sm ${auxiliaryFilter === f ? 'btn-primary' : 'btn-secondary'}`}
                      aria-pressed={auxiliaryFilter === f} onClick={() => setAuxiliaryFilter(f)}>
                      {f === 'all' ? t('usage.page.filters.all') : f === 'exclude' ? t('usage.page.filters.workOnly') : f === 'only' ? t('usage.page.filters.accessoryOnly') : t(`usage.auxiliary.kinds.${f}`)}
                      {f !== 'all' && f !== 'exclude' && <span style={{ opacity: 0.6, marginLeft: 5 }}>{f === 'only' ? auxiliaryCount : stats?.byAuxiliary?.[f] ?? 0}</span>}
                    </button>
                  ))}
                </div>
              </div>
            )}

</>}

            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <FilterLabel>{t('usage.page.filters.status')}</FilterLabel>
              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                {(['all', 'success', 'blocked', 'error'] as const).map(f => (
                    <button key={f} className={`btn btn-sm ${outcomeFilter === f ? 'btn-primary' : 'btn-secondary'}`}
                      onClick={() => setOutcomeFilter(f)}>
                      {f === 'all' ? t('usage.page.filters.all') : f === 'success' ? t('usage.page.filters.success') : f === 'blocked' ? t('usage.page.filters.blocked') : t('usage.page.filters.error')}
                    </button>
                  ))}
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }} data-testid="http-status-filter">
              <FilterLabel>{t('usage.page.filters.httpStatus')}</FilterLabel>
              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                {(['all', '429', '400', '503', 'unknown'] as const).map(f => (
                  <button key={f} className={`btn btn-sm ${statusFilter === f ? 'btn-primary' : 'btn-secondary'}`}
                    aria-pressed={statusFilter === f} onClick={() => setStatusFilter(f)}>
                    {f === 'all' ? t('usage.page.filters.all') : f === 'unknown' ? t('usage.page.filters.httpStatusUnknown') : f}
                  </button>
                ))}
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <FilterLabel>{t('usage.page.filters.cacheSwitch')}</FilterLabel>
              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                {(['all', 'switch'] as const).map(f => (
                  <button key={f} className={`btn btn-sm ${cacheSwitchFilter === f ? 'btn-primary' : 'btn-secondary'}`}
                    onClick={() => setCacheSwitchFilter(f)}>
                    {f === 'all' ? t('usage.page.filters.all') : t('usage.page.filters.cacheSwitchOn')}
                  </button>
                ))}
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 5, minWidth: 160 }}>
              <FilterLabel>{t('usage.page.filters.sessionId')}</FilterLabel>
              <input className="form-input" value={sessionId} onChange={e => setSessionId(e.target.value)}
                placeholder={t('usage.page.filters.sessionIdPlaceholder')} aria-label={t('usage.page.filters.sessionId')} />
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 5, minWidth: 160 }}>
              <FilterLabel>{t('usage.page.filters.endUser')}</FilterLabel>
              <input className="form-input" value={endUserId} onChange={e => setEndUserId(e.target.value)}
                placeholder={t('usage.page.filters.endUserPlaceholder')} aria-label={t('usage.page.filters.endUser')} />
            </div>

            {(
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5, minWidth: 160 }}>
              <FilterLabel>{t('usage.page.filters.tag')}</FilterLabel>
              <input className="form-input" value={tagFilter} onChange={e => setTagFilter(e.target.value)}
                placeholder={t('usage.page.filters.tagPlaceholder')} aria-label={t('usage.page.filters.tag')} />
            </div>
            )}

            {hasReset && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                <FilterLabel>&nbsp;</FilterLabel>
                <button className="btn btn-sm btn-secondary"
                  onClick={() => {
                    setRouterIds([]); setTokenIds([]); setExperimentIds([]); setSessionId(''); setEndUserId('');
                    setModelIds([]); setCallTypeFilter('all'); setRequestTypeFilter('all'); setAuxiliaryFilter('all'); setOutcomeFilter('all'); setStatusFilter('all'); setCacheSwitchFilter('all'); setTagFilter('');
                  }}>
                  {t('usage.page.filters.resetFilters')}
                </button>
              </div>
            )}
          </div>
        </div>

        {loading ? (
          <div className="loading-center"><div className="spinner" /></div>
        ) : fetchError ? (
          <div className="empty-state" style={{ color: 'var(--danger)' }}>
            <p>{t('usage.page.errors.loadFailedPrefix')} <strong>{fetchError}</strong></p>
            <button className="btn btn-sm btn-secondary" style={{ marginTop: 8 }} onClick={handleRefreshNow}>{t('usage.page.errors.retry')}</button>
          </div>
        ) : !stats ? null : (
          <>
            {/* MCP calls are not model calls: no summary, chart or ranking can describe them, so none is shown (ROUT-588). */}
            {callTypeFilter === 'mcp' ? <p className="field-hint" style={{ margin: '0 0 16px' }}>{t('usage.page.mcpNote')}</p> : <>
            {/* Summary */}
            <div className="stats-grid" style={{ marginBottom: 24 }}>
              {/* Same reading as the Overview: what routing saved belongs to the
                  number it changed, not to a card of its own (T201/T209). */}
              <CostCard totalCost={stats.summary.totalCost} unpricedCalls={stats.summary.unpricedCalls ?? 0} unknownTokenCalls={stats.summary.unknownTokenCalls ?? 0} subscriptionCalls={stats.summary.subscriptionCalls ?? 0} subscriptionOnly={stats.summary.subscriptionOnly ?? false} {...(savingsStats?.savings ? { savings: savingsStats.savings } : {})} />
              <TokensCard inputTokens={tokenTotals.input} outputTokens={tokenTotals.output} cache={tokenTotals.cache} unknownCalls={tokenTotals.unknownCalls}
                {...(savingsStats?.savings ? { savings: savingsStats.savings } : {})} />
              <div className="stat-card">
                <div className="stat-label">{t('usage.page.stats.totalCalls')}</div>
                <div className="stat-value">{stats.summary.totalCalls}</div>
              </div>
              <div className="stat-card" style={{ cursor: 'pointer', outline: callTypeFilter === 'completion' ? '2px solid var(--primary)' : 'none', outlineOffset: 2 }}
                onClick={() => setCallTypeFilter(f => f === 'completion' ? 'all' : 'completion')}>
                <div className="stat-label" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span style={{ width: 8, height: 8, borderRadius: '50%', background: 'var(--primary)', display: 'inline-block' }} />
                  {t('usage.page.stats.completionCalls')}
                </div>
                <div className="stat-value">{stats.summary.completionCalls ?? stats.summary.totalCalls}</div>
                <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: 2 }}><CostValue usd={stats.summary.completionCost ?? null} subscriptionCalls={stats.summary.completionSubscriptionCalls} subscriptionOnly={stats.summary.completionSubscriptionOnly} excludedCalls={stats.summary.completionUnknownCostCalls} format={formatUsd4} /></div>
              </div>
              <div className="stat-card" style={{ cursor: 'pointer', outline: callTypeFilter === 'routing' ? '2px solid var(--accent)' : 'none', outlineOffset: 2 }}
                onClick={() => setCallTypeFilter(f => f === 'routing' ? 'all' : 'routing')}>
                <div className="stat-label" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span style={{ width: 8, height: 8, borderRadius: '50%', background: 'var(--accent)', display: 'inline-block' }} />
                  {t('usage.page.stats.routerCalls')}
                </div>
                <div className="stat-value">{stats.summary.routingCalls ?? 0}</div>
                <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: 2 }}><CostValue usd={stats.summary.routingCost ?? null} subscriptionCalls={stats.summary.routingSubscriptionCalls} subscriptionOnly={stats.summary.routingSubscriptionOnly} excludedCalls={stats.summary.routingUnknownCostCalls} format={formatUsd4} /></div>
                <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: 2, maxWidth: 220 }}>{t('usage.page.stats.routerCallsHint')}</div>
              </div>
              {(stats.summary.guardrailCalls ?? 0) > 0 && (
                <div className="stat-card">
                  <div className="stat-label" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span style={{ width: 8, height: 8, borderRadius: '50%', background: '#ef4444', display: 'inline-block' }} />
                    {t('usage.page.stats.guardrailCalls')}
                  </div>
                  <div className="stat-value">{stats.summary.guardrailCalls}</div>
                  <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: 2 }}><CostValue usd={stats.summary.guardrailCost ?? null} subscriptionCalls={stats.summary.guardrailSubscriptionCalls} subscriptionOnly={stats.summary.guardrailSubscriptionOnly} excludedCalls={stats.summary.guardrailUnknownCostCalls} format={formatUsd4} /></div>
                </div>
              )}
              {(stats.summary.blockedCalls ?? 0) > 0 && (
                <div className="stat-card">
                  <div className="stat-label" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span style={{ width: 8, height: 8, borderRadius: '50%', background: 'var(--color-warning, #f59e0b)', display: 'inline-block' }} />
                    {t('usage.page.stats.blockedCalls')}
                  </div>
                  <div className="stat-value">{stats.summary.blockedCalls}</div>
                </div>
              )}
              {(stats.summary.cacheSwitch?.switches ?? 0) > 0 && (
                <div className="stat-card" style={{ cursor: 'pointer', outline: cacheSwitchFilter === 'switch' ? '2px solid var(--warning)' : 'none', outlineOffset: 2 }}
                  onClick={() => setCacheSwitchFilter(f => f === 'switch' ? 'all' : 'switch')} data-testid="cache-switch-card">
                  <div className="stat-label">{t('usage.page.stats.cacheSwitch')}</div>
                  <div className="stat-value">{stats.summary.cacheSwitch?.switches}</div>
                  <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: 2 }}>
                    {/* No switch with a token count: the total is unknown, not 0. */}
                    {t('usage.page.stats.cacheSwitchRewritten', {
                      tokens: stats.summary.cacheSwitch?.unknownTokenSwitches === stats.summary.cacheSwitch?.switches
                        ? t('usage.record.cacheSwitch.unknown') : (stats.summary.cacheSwitch?.rewrittenTokens ?? 0).toLocaleString(),
                    })}
                  </div>
                  {(stats.summary.cacheSwitch?.unknownTokenSwitches ?? 0) > 0 && (
                    <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: 2 }}>
                      {t('common.savings.tokensUnknown', { count: stats.summary.cacheSwitch!.unknownTokenSwitches })}
                    </div>
                  )}
                </div>
              )}
              <div className="stat-card">
                <div className="stat-label">{t('usage.page.stats.errors')}</div>
                <div className="stat-value" style={{ color: stats.summary.errorCalls > 0 ? 'var(--danger)' : 'var(--success)' }}>
                  {stats.summary.errorCalls}
                </div>
              </div>
            </div>

            {/* What routing saved over the filtered window, the same chart the Overview carries (T209) */}
            {savingsData.length > 0 && (
              <SavingsCard
                key={dateRange.label}
                data={savingsData}
                baselineIds={savingsStats?.series?.baselineModelIds ?? []}
                {...(savingsStats?.savings ? { savings: savingsStats.savings } : {})}
                metric={savingsMetric}
                onMetric={setSavingsMetric}
                resetKey={dateRange.label}
              />
            )}

            {/* Cache and quota of the filtered window (ROUT-1259). Every router filtered and passthrough: nothing is measured. */}
            {stats.cacheQuota && <CacheQuotaSection summary={stats.cacheQuota} cachedInputTokens={stats.summary.cachedInputTokens} {...(savingsStats?.savings ? { savings: savingsStats.savings } : {})}
              {...(routerIds.length === 1 ? { routerId: routerIds[0]! } : {})} passthrough={routerIds.length > 0 && routerIds.every(id => routers.find(r => r.id === id)?.kind === 'passthrough')} />}

            {/* Ranking by model, token or router (ROUT-1101); the model view keeps the table with performance columns + Rank. */}
            <UsageBreakdownSection view={breakdownView} onView={setBreakdownView} compare={breakdownCompare} onCompare={setBreakdownCompare}
              resolveWindow={resolveWindow} routers={routers} deletedModelIds={deletedModelIds} refreshKey={quotaRefresh} pollInterval={pollInterval}
              filters={{ routerIds, modelIds, tokenIds, experimentIds, callType: apiCallType, requestType: requestTypeFilter, auxiliary: auxiliaryFilter,
                outcome: outcomeFilter, cacheSwitch: cacheSwitchFilter === 'switch', sessionId: sessionId.trim(), endUserId: endUserId.trim(), tag: tagFilter.trim() }}>
            {sortedModelRows.length > 0 && (() => {
              const modelPages = Math.ceil(sortedModelRows.length / MODEL_ROWS_PER_PAGE);
              const currentPage = Math.min(modelPage, modelPages);
              const visibleRows = sortedModelRows.slice((currentPage - 1) * MODEL_ROWS_PER_PAGE, currentPage * MODEL_ROWS_PER_PAGE);
              const thS: React.CSSProperties = { cursor: 'pointer', userSelect: 'none', whiteSpace: 'nowrap' };
              const th = (label: string, key: ModelSortKey, align?: 'right') => (
                <th style={align ? { ...thS, textAlign: align } : thS}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', justifyContent: align === 'right' ? 'flex-end' : undefined }}
                    onClick={() => handleModelSort(key)}>
                    {label}<SortIcon col={key} sortKey={modelSortKey} sortDir={modelSortDir} />
                  </span>
                </th>
              );
              return (
                <div className="table-wrap" style={{ marginBottom: 24 }}>
                  <table>
                    <thead>
                      <tr>
                        {th(t('usage.page.table.rank'), 'rank')}
                        {th(t('usage.page.table.model'), 'model')}
                        {th(t('usage.page.table.provider'), 'provider')}
                        {th(t('usage.page.table.calls'), 'calls', 'right')}
                        {th(t('usage.page.table.errors'), 'errors', 'right')}
                        {th(t('usage.page.table.successRate'), 'successRate', 'right')}
                        {th(t('usage.page.table.avgLatency'), 'avgLatency', 'right')}
                        {th(t('usage.page.table.p95Latency'), 'p95Latency', 'right')}
                        {th(t('usage.page.table.inputTokens'), 'inputTokens', 'right')}
                        {th(t('usage.page.table.outputTokens'), 'outputTokens', 'right')}
                        {th(t('usage.page.table.costPer1k'), 'costPer1k', 'right')}
                        {th(t('usage.page.table.cost'), 'cost', 'right')}
                      </tr>
                    </thead>
                    <tbody>
                      {visibleRows.map(({ modelId, v, successRate, costPer1k, rank, provider }) => {
                        const isBest = modelId === bestModelId;
                        const displayRank = rank === Infinity ? '—' : String(rank);
                        return (
                          <tr key={modelId}>
                            <td style={{ color: 'var(--text-muted)', fontVariantNumeric: 'tabular-nums' }}>
                              {isBest
                                ? <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                                    <Star size={13} fill="var(--warning)" color="var(--warning)" aria-label={t('usage.page.table.bestCostPerformance')} />
                                    {displayRank}
                                  </span>
                                : displayRank}
                            </td>
                            <td>
                              <span className="mono">{modelId}</span>
                              {deletedModelIds.includes(modelId) && <span className="badge badge-neutral" style={{ marginLeft: 6 }}>{t('usage.page.table.deleted')}</span>}
                            </td>
                            <td style={{ color: 'var(--text-secondary)' }}>{providerLabel(provider)}</td>
                            <td style={{ textAlign: 'right' }}>{v.calls}</td>
                            <td style={{ textAlign: 'right', color: v.errors > 0 ? 'var(--danger)' : 'inherit' }}>
                              {v.errors}
                              {v.errors > 0 && (
                                <div className="mono" style={{ fontSize: '0.72rem', color: 'var(--text-secondary)' }} data-testid="errors-by-status">
                                  {Object.entries(v.errorsByStatus ?? {}).map(([s, n]) => `${s === 'unknown' ? t('usage.page.filters.httpStatusUnknown') : s}×${n}`).join(' ')}
                                </div>
                              )}
                            </td>
                            <td style={{ textAlign: 'right' }}>{(successRate * 100).toFixed(1)}%</td>
                            <td style={{ textAlign: 'right' }}>{Math.round(v.avgLatencyMs)} ms</td>
                            <td style={{ textAlign: 'right' }}>{Math.round(v.p95LatencyMs)} ms</td>
                            <td style={{ textAlign: 'right' }}>{modelTokens(v.inputTokens, v)}</td>
                            <td style={{ textAlign: 'right' }}>{modelTokens(v.outputTokens, v)}</td>
                            <td style={{ textAlign: 'right' }} className="mono">
                              {Number.isFinite(costPer1k) ? fmtCost(costPer1k) : !v.subscriptionCalls && (v.cost == null || v.unknownCostCalls || v.unknownTokenCalls)
                                ? <span className="text-muted" title={t('timeline.list.unknownCost')}>{t('usage.record.sections.tokensUnknown')}</span>
                                : <span style={{ color: 'var(--text-muted)' }} title={v.subscriptionCalls ? t('common.cost.subscriptionHint') : undefined}>—</span>}
                            </td>
                            <td style={{ textAlign: 'right' }} className="mono"><CostValue usd={v.cost} subscriptionCalls={v.subscriptionCalls} subscriptionOnly={v.subscriptionOnly} excludedCalls={v.unknownCostCalls} /></td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                  <Pagination page={currentPage} totalPages={modelPages} onPage={setModelPage} total={t('connections.tree.modelCount', { count: sortedModelRows.length })} />
                </div>
              );
            })()}
            </UsageBreakdownSection>

            {/* Token consumption on quota models (ROUT-1062): router and token filters apply, model and call filters do not. */}
            <QuotaConsumptionSection resolveWindow={resolveWindow} routerIds={routerIds} tokenIds={tokenIds} experimentIds={experimentIds} routers={routers}
              refreshKey={quotaRefresh} pollInterval={pollInterval} />

            </>}

            {/* Calls: one list, newest first, requests still being served on top; the detail opens in the side panel */}
            <h3 style={{ fontSize: '0.85rem', fontWeight: 600, color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em', margin: '0 0 12px' }}>
              {t('usage.page.recentCalls.title')}
            </h3>
            <CallsList
              dateRange={dateRange} routerIds={routerIds} modelIds={modelIds} tokenIds={tokenIds} experimentIds={experimentIds} sessionId={sessionId} endUserId={endUserId}
              requestType={requestTypeFilter} auxiliary={auxiliaryFilter} cacheSwitch={cacheSwitchFilter === 'switch'} tag={tagFilter}
              kind={callTypeFilter === 'completion' ? 'attempt' : callTypeFilter} outcome={outcomeFilter} status={statusFilter}
              routerNames={routerNames} experimentNames={experimentNames} live={liveMode} refreshKey={listRefresh} />
          </>
        )}
        {openCall
          ? <UsageCallDrawer id={openCall} onClose={() => setOpenCall(null)} onRedirect={setOpenCall} />
          : openRequest && <UsageRequestDrawer id={openRequest} onClose={() => setOpenCall(null)} />}
      </div>
    </>
  );
}
