import { Command } from 'commander';
import chalk from 'chalk';
import Table from 'cli-table3';
import { AUXILIARY_FILTERS, AUXILIARY_KINDS, CALL_TYPES, REQUEST_TYPES, TIMELINE_EVENT_KINDS, auxiliaryKindLabel, isAuxiliaryFilter, optimizerLabel, requestTypeLabel, type AppliedCallConfig, type CallSummary, type ExperimentConfig, type AuxiliaryKind, type CacheTotals, type CacheSwitchStat, type CacheQuotaMetrics, type CacheQuotaSummary, type RequestType, type SavingsSummary, type TimelineEvent, type TimelineGroup, type UsageSeries, type InFlightRequest, type QuotaAlertStatus, type QuotaConsumptionResponse, type TokenTotals, USAGE_GROUP_BY, type UsageGroupBy, type UsageAggregateResponse, type UsageAggregateRow, type RoutingMemoryStat } from '@routerly/shared';
import { api } from '../api.js';
import { fmtUsd, fmtSubscription, recordSubscription, unknownCostSuffix, type SubscriptionFigures } from '../lib/fmt.js';
import { callSummaryLines, forwardedUnreadText, routingMemoryText } from '../lib/call-summary.js';
import { appliedCallConfigText, callConfigTraceLines, compatTraceLine, COMPAT_MESSAGES } from '../lib/call-config.js';
import { requestTraceLines } from '../lib/fallback-trace.js';
import { isToolLoopEvent, toolLoopLine, type ToolLoopTraceEntry } from '../lib/tool-loop.js';
import { promotionGuardEntries, promotionGuardLines, type TraceLine } from '../lib/promotion-guard.js';

/** Token sum of a model row: n/a when every call lacked a count, "+N n/a" when only some did (ROUT-663). */
const fmtTokens = (n: number, m: { calls: number; unknownTokenCalls?: number }) => {
  const u = m.unknownTokenCalls ?? 0;
  if (u === 0) return n.toLocaleString();
  return u >= m.calls ? 'n/a' : `${n.toLocaleString()} (+${u} n/a)`;
};
/** A cache sum (ROUT-1135): n/a when no call reported it, "+N n/a" when some calls carry no cache data. */
const fmtCache = (n: number | null | undefined, unknownCalls = 0) => {
  if (n == null) return 'n/a';
  return unknownCalls > 0 ? `${n.toLocaleString()} (+${unknownCalls} n/a)` : n.toLocaleString();
};
/**
 * A total in USD; an unknown cost (null) says so instead of printing $0 (ROUT-778).
 * Calls left out are named by their cause: no price, or no token count from the provider (ROUT-663).
 */
const usdTotal = (n: number | null, unpriced = 0, noTokens = 0, sub: SubscriptionFigures = {}) => {
  // Subscription calls are named, never a $0 (ROUT-1147): all of them -> the words alone, some -> appended to the amount.
  if (sub.subscriptionOnly && (sub.subscriptionCalls ?? 0) > 0) return fmtSubscription(n, sub);
  const text = usdBase(n, unpriced, noTokens);
  return n == null || !sub.subscriptionCalls ? text : `${text} + ${sub.subscriptionCalls} ${sub.subscriptionCalls === 1 ? 'call' : 'calls'} included in subscription`;
};
const usdBase = (n: number | null, unpriced: number, noTokens: number) => {
  const noTokenText = `${noTokens} call${noTokens === 1 ? '' : 's'} without token count`;
  const left = [...(unpriced > 0 ? [`${unpriced} unpriced call${unpriced === 1 ? '' : 's'}`] : []), ...(noTokens > 0 ? [noTokenText] : [])];
  const tail = left.length > 0 ? ` (${left.join(' and ')} not included)` : '';
  return n == null ? `n/a${tail}` : `${fmtUsd(n, 6)} USD${tail}`;
};

// Accept a router name or ID; an unknown value fails instead of matching nothing.
async function resolveRouterId(nameOrId: string): Promise<string> {
  const routers = await api<{ id: string; name: string }[]>('GET', '/api/routers');
  const router = routers.find(r => r.id === nameOrId || r.name === nameOrId);
  if (!router) {
    console.error(chalk.red(`Router "${nameOrId}" not found. Run \`routerly router list\` to see available routers.`));
    process.exit(1);
  }
  return router.id;
}

interface UsageByModel extends Partial<CacheTotals>, SubscriptionFigures {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  /** Input tokens served from the provider's prompt cache (subset of inputTokens). */
  cachedInputTokens?: number;
  /** Calls with no token count from the provider (ROUT-663). */
  unknownTokenCalls?: number;
  /** Successful calls with no known price, left out of `cost` (RLY-775). */
  unknownCostCalls?: number;
  cost: number | null;
  errors: number;
}

/** ROUT-1266: plain words for why the inertia hold ended before the call (same meanings as the dashboard). Unknown reasons print as n/a. */
const PIN_RELEASE_WORDS: Record<string, string> = {
  limit: 'limit reached',
  privacy: 'privacy',
  resilience: 'provider cooling down or failing',
  excluded_by_policy: 'excluded by policy',
  model_unavailable: 'model no longer available',
  client_model: 'client asked for another model',
  demoted: 'demoted by policies',
  upstream_failed: 'held model failed',
};

/** Under the model of a call that changed it: what the change cost (ROUT-1108). Unknown values print as n/a. */
function cacheSwitchLines(s: CacheSwitchStat | undefined): string[] {
  if (!s) return [];
  return [
    chalk.yellow(`model change from ${s.fromModel}`),
    chalk.dim(`rewritten: ${s.rewrittenTokens === null ? 'n/a' : `${s.rewrittenTokens.toLocaleString('en-US')} tok`} · cost: ${s.cost === null ? 'n/a' : fmtUsd(s.cost, 6)}`),
    // The one reason there is today: the conversation reached another model while the cache was warm.
    chalk.dim('reason: other model within cache TTL'),
    ...(s.pinReleased ? [chalk.dim(`hold released: ${PIN_RELEASE_WORDS[s.pinReleased] ?? 'n/a'}`)] : []),
  ];
}

/** Same shape as `summary.cacheSwitch` of GET /api/usage (ROUT-1108). */
interface CacheSwitchFigures {
  uncachedInputTokens: number | null;
  switches: number;
  rewrittenTokens: number;
  unknownTokenSwitches: number;
  cost: number | null;
  unpricedSwitches: number;
}

interface UsageResponse {
  /** Requests still being served (no tokens or cost yet). */
  inFlight?: InFlightRequest[];
  summary: Partial<CacheTotals> & {
    /** Null when no successful call has a known cost (ROUT-778). */
    totalCost: number | null;
    /** Successful calls included in a subscription (ROUT-1338), whole and per call type. */
    subscriptionCalls?: number; subscriptionOnly?: boolean;
    completionSubscriptionCalls?: number; completionSubscriptionOnly?: boolean;
    routingSubscriptionCalls?: number; routingSubscriptionOnly?: boolean;
    guardrailSubscriptionCalls?: number; guardrailSubscriptionOnly?: boolean;
    unpricedCalls?: number;
    unknownTokenCalls?: number;
    totalCalls: number;
    successCalls: number;
    errorCalls: number;
    blockedCalls?: number;
    routingCalls?: number;
    completionCalls?: number;
    guardrailCalls?: number;
    routingCost?: number | null;
    completionCost?: number | null;
    guardrailCost?: number | null;
    /** Successful calls with no known price, per call type (RLY-775). */
    completionUnknownCostCalls?: number; routingUnknownCostCalls?: number; guardrailUnknownCostCalls?: number;
    /** Prompt-cache cost of model changes in the window (ROUT-1108). */
    cacheSwitch?: CacheSwitchFigures;
    /** Time to first token over the client calls, reasoning included, and to the first token of the answer (ROUT-1331). */
    ttftMedianMs?: number; ttftP95Ms?: number; ttftSamples?: number;
    answerTtftMedianMs?: number; answerTtftP95Ms?: number; answerTtftSamples?: number;
  };
  byModel: Record<string, UsageByModel>;
  deletedModelIds?: string[];
  /** Calls per request type in the window, counted before `--type` narrowed it (T210). */
  byRequestType?: Record<string, number>;
  /** Records of accessory requests per kind in the window, counted before the type filters (ROUT-1110). */
  byAuxiliary?: Partial<Record<AuxiliaryKind, number>>;
  records: Array<{
    /** Kind of an accessory request; absent = work. */
    auxiliary?: AuxiliaryKind;
    timestamp: string;
    routerId: string;
    /** Router token the call authenticated with. Absent on records written before it was tracked. */
    tokenId?: string;
    /** Experiment the call was routed by, when it came in on an experiment token. */
    experimentId?: string;
    /** Variant that served it; absent when not recorded (older calls left with only the experiment's token). */
    experimentVariantId?: string;
    modelId: string;
    inputTokens: number;
    outputTokens: number;
    /** Provider reported no token counts: show n/a, not 0. */
    tokensUnknown?: true;
    /** Cache reads and writes; absent = not measured (ROUT-1135). */
    cachedInputTokens?: number;
    cacheCreationInputTokens?: number;
    /** Null when the call has no known price: an unknown cost, never 0 (RLY-775). */
    cost: number | null;
    latencyMs: number;
    outcome: string;
    /** HTTP status of the failed attempt; absent = unknown (ROUT-1098). */
    errorStatus?: number;
    callType?: string;
    /** Routing calls only: what the call decided for (ROUT-1000). */
    purpose?: string;
    requestType?: string;
    /** Set when a passthrough exception rule picked the model. */
    routedBy?: 'exception';
    /** Call configuration the call was served with (ROUT-306). Absent when none applied. */
    callConfig?: AppliedCallConfig;
    cacheSwitch?: CacheSwitchStat;
    forwardedUnread?: string;
  }>;
  /** Present only when the request asked for it with `savings=1` (T61). */
  savings?: SavingsSummary;
  /** Present only when the request asked for it with `series=1` (T81). */
  series?: UsageSeries;
  /** Present when the request asked for it with `cacheQuota=1` (ROUT-1259). */
  cacheQuota?: CacheQuotaSummary;
}

/** A measure of the API's cacheQuota block: n/a when absent (never 0), with the calls it left out. */
function cqCell(v: string | null, excluded: number): string {
  return `${v ?? 'n/a'}${excluded > 0 ? ` (${excluded} excl.)` : ''}`;
}
const cqNum = (n: number | null, digits = 0) => (n === null ? null : n.toLocaleString('en-US', { maximumFractionDigits: digits }));
const cqPct = (n: number | null) => (n === null ? null : `${(n * 100).toFixed(1)}%`);

function cqRow(m: CacheQuotaMetrics): string[] {
  const quotaExcl = m.unweightedCalls + m.unknownTokenCalls + m.unclassifiedCalls;
  const peak = m.quotaTokensPeakHour;
  return [
    cqCell(cqPct(m.hitRate), m.callsWithoutCacheData),
    cqCell(cqNum(m.cacheWriteTokensPerMessage), m.requestsWithoutTrace),
    cqCell(cqNum(m.modelSwitchesPerTask, 2), m.callsWithoutTask),
    cqCell(cqNum(m.routingCallsPerRequest, 2), m.routingCallsWithoutTrace),
    cqCell(cqNum(m.quotaTokensLastHour), quotaExcl),
    peak ? `${peak.hour.slice(0, 13).replace('T', ' ')}:00 UTC: ${peak.tokens.toLocaleString('en-US')}` : 'n/a',
    cqCell(cqNum(m.quotaTokens), quotaExcl),
    cqPct(m.quotaShare) ?? 'n/a',
  ];
}

const CQ_HEAD = ['Hit rate', 'Cache writes/msg', 'Model changes/task', 'Routing calls/req', 'Quota last hour', 'Peak hour', 'Quota period', 'Share of connection'];

/** Prints the cacheQuota block as the API computed it: no arithmetic here (ROUT-1260). */
async function printCacheQuota(cq: CacheQuotaSummary | undefined, deletedModelIds: string[] = []): Promise<void> {
  if (!cq) return;
  // Same row labels as the sibling tables: router as `name (id)`, deleted models marked.
  const alerts = Object.entries(cq.usageAlerts ?? {});
  const names = Object.keys(cq.byRouter).length > 0 || alerts.length > 0 ? await routerNames() : new Map<string, string>();
  const label = { Router: (id: string) => (names.has(id) ? `${names.get(id)} (${id})` : id), Model: (id: string) => (deletedModelIds.includes(id) ? `${id} (deleted)` : id) };
  const t = cqRow(cq.total);
  console.log(chalk.gray(`\nCache and quota — total: ${CQ_HEAD.slice(0, 7).map((h, i) => `${h.toLowerCase()} ${t[i]}`).join('  |  ')}`));
  for (const [kind, rows] of [['Router', cq.byRouter], ['Model', cq.byModel]] as const) {
    const entries = Object.entries(rows);
    if (entries.length === 0) continue;
    const table = new Table({ head: [kind, ...CQ_HEAD].map(h => chalk.cyan(h)) });
    for (const [id, m] of entries) table.push([label[kind](id), ...cqRow(m)]);
    console.log(table.toString());
  }
  // Consumption alerts (ROUT-1275): the state the API judged, no computing here.
  if (alerts.length > 0) {
    console.log(chalk.gray('Consumption alerts (last 60 minutes):'));
    const state = (exceeded: boolean | null, nd: string) => (exceeded === true ? chalk.red('over') : exceeded === false ? 'ok' : `n/a (${nd})`);
    const num = (v: number | null) => (v === null ? 'n/a' : v.toLocaleString());
    for (const [id, a] of alerts) {
      if (a.quotaRate) {
        console.log(`  ${label.Router(id)} · quota tokens per hour: ${num(a.quotaRate.value)} / ${a.quotaRate.threshold.toLocaleString()} · ${state(a.quotaRate.exceeded, 'calls without weights or token counts')}${a.quotaRate.enabled ? '' : ' (off)'}`);
      }
      if (a.cacheWrites) {
        console.log(`  ${label.Router(id)} · cache writes per message: ${num(a.cacheWrites.value)} / ${a.cacheWrites.threshold.toLocaleString()} · ${state(a.cacheWrites.exceeded, `fewer than ${a.cacheWrites.minRequests} requests with cache writes`)}${a.cacheWrites.enabled ? '' : ' (off)'}`);
      }
    }
  }
  console.log(chalk.gray('n/a = nothing to measure; (N excl.) = calls left out of that measure.'));
}

/**
 * Validate `--type` against the request types the service knows (T60). Rejecting
 * here keeps a typo from silently returning an empty report.
 */
function parseRequestType(value: string): string {
  if (!(REQUEST_TYPES as readonly string[]).includes(value)) {
    console.error(chalk.red(`Error: unknown type '${value}'. Expected one of: ${REQUEST_TYPES.join(', ')}`));
    process.exit(1);
  }
  return value;
}

/**
 * Validate `--caller`, the CLI side of the dashboard's Caller filter. The
 * service treats `completion` as "everything a client asked for", legacy
 * records without a `callType` included.
 */
function parseCallType(value: string): string {
  if (!(CALL_TYPES as readonly string[]).includes(value)) {
    console.error(chalk.red(`Error: unknown caller '${value}'. Expected one of: ${CALL_TYPES.join(', ')}`));
    process.exit(1);
  }
  return value;
}

function parseGroupBy(value: string): UsageGroupBy {
  if (!(USAGE_GROUP_BY as readonly string[]).includes(value)) {
    console.error(chalk.red(`Error: unknown group '${value}'. Expected one of: ${USAGE_GROUP_BY.join(', ')}`));
    process.exit(1);
  }
  return value as UsageGroupBy;
}

function parseAuxiliary(value: string): string {
  if (!isAuxiliaryFilter(value)) {
    console.error(chalk.red(`Error: unknown auxiliary value '${value}'. Expected one of: ${AUXILIARY_FILTERS.join(', ')}`));
    process.exit(1);
  }
  return value;
}

const AUXILIARY_OPTION = ['--auxiliary <value>', `Filter accessory requests: ${AUXILIARY_FILTERS.join(' | ')} (only = every accessory kind, exclude = work only)`] as const;

/** Marker after a cell of an accessory request; empty for work. */
const auxiliaryMark = (kind: AuxiliaryKind | undefined) => (kind ? chalk.magenta(` [${auxiliaryKindLabel(kind)}]`) : '');

interface TimelineResponse {
  groups: TimelineGroup[];
  /** Requests still being served (page 1, no outcome/kind filter). */
  inFlight?: InFlightRequest[];
  totals: { groups: number; requests?: number; events: number; cost: number | null; subscriptionCalls?: number; subscriptionOnly?: boolean; unpricedCalls?: number; unknownTokenCalls?: number; eventsByKind: Record<string, number> };
  pagination: { page: number; pageSize: number; totalRecords: number; totalPages: number };
}

/** A request made only of MCP or proxy activity: no model call, so no cost to know (RLY-775). */
const onlyActivity = (g: { events: TimelineEvent[] }) => g.events.every(e => e.recordId === undefined);

/** The events of one request as a table; an activity event reads `-`, an unknown cost `n/a`, never 0 (RLY-775). */
function printTimelineEvents(events: TimelineEvent[]): string {
  const table = new Table({
    head: ['Time', 'Kind', 'Model / name', 'Attempt', 'Outcome', 'Duration', 'TTFT', 'Cost', 'Detail'].map(h => chalk.cyan(h)),
  });
  for (const e of events) {
    const base = e.blockedBy ? `blocked by ${e.blockedBy}` : e.errorMessage ?? (e.status !== undefined ? `HTTP ${e.status}` : '');
    const reserve = e.routingReserve ? `reserve ${e.routingReserve}` : '';
    const memory = e.routingMemory ? routingMemoryText(e.routingMemory) : '';
    const detail = [e.purpose ? `purpose ${e.purpose}` : '', reserve, memory, base, forwardedUnreadText(e.forwardedUnread), e.clientAborted ? 'client disconnected' : ''].filter(Boolean).join(' · ');
    table.push([
      new Date(e.timestamp).toLocaleTimeString(),
      e.kind,
      eventLabel(e),
      e.attempt !== undefined ? `${e.attempt}${e.final ? ' (final)' : ''}` : '-',
      colorOutcome(e.outcome),
      `${e.durationMs}ms`,
      (e.ttftMs !== undefined ? `${e.ttftMs}ms` : '-')
        + (e.answerTtftMs !== undefined && e.answerTtftMs !== e.ttftMs ? ` (answer ${e.answerTtftMs}ms)` : ''),
      e.recordId === undefined ? '-' : fmtSubscription(e.cost, recordSubscription(e), { short: true }),
      detail,
    ]);
  }
  return table.toString();
}

/** Validate `--kind` against the timeline event kinds the service knows. */
function parseTimelineKind(value: string): string {
  if (!(TIMELINE_EVENT_KINDS as readonly string[]).includes(value)) {
    console.error(chalk.red(`Error: unknown kind '${value}'. Expected one of: ${TIMELINE_EVENT_KINDS.join(', ')}`));
    process.exit(1);
  }
  return value;
}

/** The fallback marker of a request; one answered by a quota model says so (ROUT-1066). */
const fallbackLabel = (g: Pick<TimelineGroup, 'fallback' | 'quotaFallback'>): string | null =>
  g.quotaFallback ? 'quota fallback' : g.fallback ? 'fallback' : null;

/** HTTP column of `report calls`: the status of a failed attempt, `n/a` when it failed without one, `-` otherwise (ROUT-1098). */
const httpStatusCell = (r: { outcome: string; errorStatus?: number }): string | number =>
  r.errorStatus ?? (r.outcome === 'success' || r.outcome === 'blocked' ? '-' : 'n/a');

const colorOutcome = (outcome: string) =>
  outcome === 'success' ? chalk.green(outcome) : outcome === 'blocked' ? chalk.yellow(outcome) : chalk.red(outcome);

/** One-line label of an event: the model of a call, the tool or route of an activity event. */
const eventLabel = (e: TimelineEvent) => e.name ?? e.modelId ?? '-';

/**
 * What routing saved (T102), the same figures the Overview cards show, anchored
 * the same way: the costliest paid baseline, the single-model policy
 * routing replaces. The cheapest baseline follows as context, because "sending
 * everything to the cheapest model would have cost less" is true of any router
 * and reads as a verdict when it comes first.
 *
 * Free baselines are left out: "$0 saved against a local model" says nothing
 * about what routing avoided paying.
 */
function printSavingsRange(savings: SavingsSummary): void {
  const paid = [...savings.baselines.filter(b => b.cost > 0)].sort((a, b) => a.costDelta - b.costDelta);
  if (paid.length === 0) return;

  const anchor = paid[paid.length - 1]!;
  const cheapest = paid[0]!;

  console.log(chalk.gray('Cost saved:   ') + fmtUsd(anchor.costDelta, 6)
    + chalk.gray(` (vs always ${anchor.modelId})`));
  if (cheapest !== anchor) {
    console.log(chalk.gray('              ') + fmtUsd(cheapest.costDelta, 6)
      + chalk.gray(` (vs always ${cheapest.modelId})`));
  }
  console.log(chalk.gray('Tokens saved: ')
    + `${savings.optimizers.reduce((sum, o) => sum + o.tokensSaved, 0).toLocaleString()} cut by optimizers, measured`);
  console.log(chalk.gray('              ')
    + `${anchor.tokenDelta.toLocaleString()} vs always ${anchor.modelId}, estimated`);
}

/**
 * The saving broken down per bucket (T81), the table behind `--trend`.
 *
 * The counterfactual columns are priced against the costliest baseline, the
 * worst case routing avoided, which is the same figure the dashboard shows.
 */
function printSavingsTrend(series: UsageSeries | undefined): void {
  if (!series || series.points.length === 0) {
    console.log(chalk.yellow('\nNo traffic to break down.'));
    return;
  }

  console.log(chalk.bold(`\nPer ${series.bucket}`)
    + (series.baselineModelId ? chalk.gray(`, against ${series.baselineModelId}`) : ''));
  const table = new Table({
    head: ['Bucket', 'Calls', 'Cost', 'Would cost', 'Saved', 'Tokens in/out', 'Avg ms'].map(h => chalk.cyan(h)),
  });
  for (const p of series.points) {
    const saved = p.baselineCost - p.cost;
    const perCall = (ms: number) => (p.calls > 0 ? `${Math.round(ms / p.calls).toLocaleString()}` : '-');
    table.push([
      p.bucket,
      String(p.calls),
      fmtUsd(p.cost, 6),
      p.baselineCost > 0 ? fmtUsd(p.baselineCost, 6) : chalk.gray('-'),
      p.baselineCost === 0 ? chalk.gray('-')
        : saved >= 0 ? chalk.green(fmtUsd(saved, 6)) : chalk.red(`-${fmtUsd(Math.abs(saved), 6)}`),
      `${p.inputTokens.toLocaleString()} / ${p.outputTokens.toLocaleString()}`,
      perCall(p.latencyMs),
    ]);
  }
  console.log(table.toString());
}

/** No calls in the period: say what to try next (the dashboard's empty state, as text). Never printed with --json. */
function printEmptyHints(period: string, router?: string): void {
  if (period !== 'all') console.log(chalk.gray('Try --period all to look at the whole history.'));
  if (router) console.log(chalk.gray('Calls appear here after a client sends a request through this router: see `routerly clients list` to connect one.'));
}

/**
 * Experiment and variant names for `report calls` (ROUT-1304, ROUT-1022), null when the caller cannot read
 * experiments (no `experiments:read`): then only the ids are shown. A variant is named as the dashboard badge does,
 * its own name, else its router's; variant ids are only unique within their experiment. `byToken` maps each
 * experiment token to its experiment, for the calls the attribution migration left with only the token.
 */
type ExperimentLabels = { names: Map<string, { name: string; variants: Map<string, string> }>; byToken: Map<string, string> };
async function experimentLabels(): Promise<ExperimentLabels | null> {
  try {
    const list = await api<Pick<ExperimentConfig, 'id' | 'name' | 'variants' | 'tokens'>[]>('GET', '/api/experiments');
    const routers = list.some(e => e.variants.some(v => !v.name)) ? await routerNames() : new Map<string, string>();
    return {
      names: new Map(list.map(e => [e.id, { name: e.name, variants: new Map(e.variants.map(v => [v.id, v.name ?? routers.get(v.routerId) ?? v.id])) }])),
      byToken: new Map(list.flatMap(e => (e.tokens ?? []).map(t => [t.id, e.id] as const))),
    };
  } catch {
    return null;
  }
}

/** The dimmed experiment line of a `report calls` row; what the experiment no longer has reads as deleted, like the dashboard badge. */
function experimentLine(experimentId: string, variantId: string | undefined, labels: ExperimentLabels | null): string {
  const known = labels?.names.get(experimentId);
  const gone = (id: string) => (labels ? `${id} (deleted)` : id);
  const variant = variantId === undefined ? 'not recorded' : known?.variants.get(variantId) ?? gone(variantId);
  return `experiment ${known?.name ?? gone(experimentId)}, variant ${variant}`;
}

/** Router names for the quota report; a caller without `router:read` sees the ids. */
async function routerNames(): Promise<Map<string, string>> {
  try {
    const routers = await api<{ id: string; name: string }[]>('GET', '/api/routers');
    return new Map(routers.map(r => [r.id, r.name]));
  } catch {
    return new Map();
  }
}

const quotaTokenCells = (t: TokenTotals) =>
  [t.inputTokens, t.cachedInputTokens, t.cacheCreationInputTokens, t.outputTokens].map(n => fmtTokens(n, t));

/** One line per configured alert: what the current hour measured, never a zero for what was not measured. */
function quotaAlertLine(alert: QuotaAlertStatus, name: string): string {
  const threshold = `${alert.tokensPerHour.toLocaleString()} tokens per hour`;
  if (alert.state === 'off') return `  ${name}: off (threshold ${threshold})`;
  const measured = alert.tokens === null ? 'n/a' : alert.tokens.toLocaleString();
  const missing = [
    ...(alert.unknownTokenCalls > 0 ? [`${alert.unknownTokenCalls} call${alert.unknownTokenCalls === 1 ? '' : 's'} without token count`] : []),
    ...(alert.unclassifiedCalls > 0 ? [`${alert.unclassifiedCalls} unclassified call${alert.unclassifiedCalls === 1 ? '' : 's'}`] : []),
  ];
  const state = alert.state === 'high' ? chalk.red('high') : alert.state === 'unknown' ? chalk.yellow('unknown') : chalk.green('ok');
  return `  ${name}: ${state}, ${measured} this hour, threshold ${threshold}${missing.length ? ` (${missing.join(', ')})` : ''}`;
}

const n = (v: number | null | undefined) => (v == null ? '-' : v.toLocaleString('en-US'));
const signed = (v: number | null | undefined, f: (x: number) => string = x => String(x)) =>
  v == null ? '-' : v > 0 ? chalk.red(`+${f(v)}`) : v < 0 ? chalk.green(f(v)) : '0';

/** `report usage --group-by`: one row per UTC hour/day, model, router token or router (GET /api/usage/aggregate, ROUT-1100). */
function printAggregate(data: UsageAggregateResponse): void {
  const compare = !!data.compareWindow;
  const head = [data.groupBy === 'token' ? 'Router token' : data.groupBy[0]!.toUpperCase() + data.groupBy.slice(1), 'Calls', 'Errors', 'Input', 'Output', 'Cache read', 'Latency p50 / p95 (ms)', 'Cost (USD)'];
  if (compare) head.push('Δ calls', 'Δ cost');
  const table = new Table({ head: head.map(h => chalk.cyan(h)) });
  const row = (label: string, r: UsageAggregateRow | UsageAggregateResponse['totals']) => [
    label, n(r.calls), r.errors > 0 ? chalk.red(String(r.errors)) : '0', n(r.inputTokens), n(r.outputTokens), n(r.cachedInputTokens),
    `${n(r.latencyMedianMs)} / ${n(r.latencyP95Ms)}`, fmtSubscription(r.cost, r, { short: true }) + unknownCostSuffix(r.cost, r.unknownCostCalls),
    ...(compare ? [signed(r.delta?.calls), r.delta && r.delta.cost === null ? 'n/a' : signed(r.delta?.cost, x => fmtUsd(x, 6))] : []),
  ];
  for (const r of data.rows) table.push(row(r.key === null ? '(no router token)' : r.label ? `${r.label} (${r.key})` : r.key, r));
  table.push(row(chalk.bold('Total'), data.totals));
  console.log(chalk.bold(`\nUsage by ${data.groupBy} — ${data.window.from} → ${data.window.to} (UTC)\n`));
  console.log(table.toString());
  if (data.compareWindow) console.log(chalk.gray(`Compared with ${data.compareWindow.from} → ${data.compareWindow.to}`));
  const t = data.totals;
  if (t.unknownTokenCalls) console.log(chalk.gray(`${t.unknownTokenCalls} call${t.unknownTokenCalls === 1 ? '' : 's'} without token count: not in the token columns or the cost.`));
  if (t.unpricedCalls) console.log(chalk.gray(`${t.unpricedCalls} successful call${t.unpricedCalls === 1 ? '' : 's'} without a price: not in the cost.`));
  if (t.unknownCacheCalls) console.log(chalk.gray(`${t.unknownCacheCalls} call${t.unknownCacheCalls === 1 ? '' : 's'} without cache data: not in the cache column.`));
}

export function makeReportCommand(): Command {
  // `routerly usage …` is the same group under the name of the API it reads (ROUT-1062).
  const cmd = new Command('report').alias('usage').description('View usage and cost reports');

  cmd.command('usage')
    .description('Show aggregated usage by model')
    .addHelpText('after', `
Examples:
  # Monthly usage summary (default)
  routerly report usage

  # Weekly usage
  routerly report usage --period weekly

  # Usage for a specific router
  routerly report usage --router my-api

  # All-time usage across all routers
  routerly report usage --period all

  # Only embedding calls
  routerly report usage --type embedding

  # Work only, without the accessory requests of coding clients
  routerly report usage --auxiliary exclude

  # Only the calls the router made to decide where to route
  routerly report usage --caller routing

  # Only the traffic that came in on one router token
  routerly report usage --token 3f2b1c4d-...

  # Today by UTC hour, against the same length just before
  routerly report usage --period daily --group-by hour --compare

  # One row per router token (client), last week
  routerly report usage --period weekly --group-by token
`)
    .option('--period <period>', 'Period: daily | weekly | monthly | all', 'monthly')
    .option('--from <date>', 'Start of a custom window, ISO 8601 (UTC when no zone); replaces --period')
    .option('--to <date>', 'End of a custom window, ISO 8601')
    .option('--group-by <group>', `One row per: ${USAGE_GROUP_BY.join(' | ')} (UTC hours and days)`, parseGroupBy)
    .option('--compare', 'With --group-by: add the window just before this one (same length) and the difference')
    .option('--router <name|id>', 'Filter by router name or ID')
    .option('--type <type>', `Filter by request type: ${REQUEST_TYPES.join(' | ')}`, parseRequestType)
    .option(...AUXILIARY_OPTION, parseAuxiliary)
    .option('--caller <caller>', `Filter by who made the call: ${CALL_TYPES.join(' | ')}`, parseCallType)
    .option('--session-id <id>', 'Filter by session ID')
    .option('--end-user <id>', 'Filter by end-user ID')
    .option('--token <id>', 'Filter by router token ID (comma-separated for several)')
    .option('--experiment <id>', 'Filter by experiment ID: the calls made with its token (comma-separated for several)')
    .option('--tag <key=value>', 'Filter by tag (key=value)')
    .option('--cache-switch', 'Only calls that moved their conversation to another model and rewrote its cached context')
    .option('--json', 'Output as JSON')
    .action(async (opts: { period: string; from?: string; to?: string; groupBy?: UsageGroupBy; compare?: boolean; router?: string; type?: string; auxiliary?: string; caller?: string; sessionId?: string; endUser?: string; token?: string; experiment?: string; tag?: string; cacheSwitch?: boolean; json?: boolean }) => {
      try {
        if (opts.compare && !opts.groupBy) throw new Error('--compare needs --group-by');
        const params = new URLSearchParams({ period: opts.from || opts.to ? 'custom' : opts.period });
        if (opts.from) params.set('from', opts.from);
        if (opts.to) params.set('to', opts.to);
        if (opts.router) params.set('routerId', await resolveRouterId(opts.router));
        if (opts.type) params.set('requestType', opts.type);
        if (opts.auxiliary) params.set('auxiliary', opts.auxiliary);
        if (opts.caller) params.set('callType', opts.caller);
        if (opts.sessionId) params.set('sessionId', opts.sessionId);
        if (opts.endUser) params.set('endUserId', opts.endUser);
        if (opts.token) params.set('tokenIds', opts.token);
        if (opts.experiment) params.set('experimentIds', opts.experiment);
        if (opts.tag) {
          const [key, value] = opts.tag.split('=');
          if (key && value) params.set(`tag[${key}]`, value);
        }
        if (opts.cacheSwitch) params.set('cacheSwitch', 'true');

        if (opts.groupBy) {
          params.set('groupBy', opts.groupBy);
          if (opts.compare) params.set('compare', 'previous');
          const grouped = await api<UsageAggregateResponse>('GET', `/api/usage/aggregate?${params.toString()}`);
          if (opts.json) console.log(JSON.stringify(grouped, null, 2)); else printAggregate(grouped);
          return;
        }

        params.set('cacheQuota', '1');
        const data = await api<UsageResponse>('GET', `/api/usage?${params.toString()}`);

        if (opts.json) { console.log(JSON.stringify(data, null, 2)); return; }

        if (data.summary.totalCalls === 0) {
          console.log(chalk.yellow(`No usage records for period: ${opts.period}`));
          printEmptyHints(opts.period, opts.router);
          await printCacheQuota(data.cacheQuota, data.deletedModelIds);
          return;
        }

        console.log(chalk.bold(`\nUsage report — ${opts.period.toUpperCase()}\n`));
        const table = new Table({
          head: ['Model', 'Calls', 'Errors', 'Input tokens', 'Cache read', 'Cache write', 'Output tokens', 'Cost (USD)'].map(h => chalk.cyan(h)),
        });

        for (const [model, stats] of Object.entries(data.byModel)) {
          table.push([
            data.deletedModelIds?.includes(model) ? `${model} (deleted)` : model,
            stats.calls,
            stats.errors > 0 ? chalk.red(String(stats.errors)) : '0',
            fmtTokens(stats.inputTokens, stats),
            fmtCache(stats.cachedInputTokens, stats.unknownCacheCalls),
            fmtCache(stats.cacheCreationInputTokens, stats.unknownCacheCalls),
            fmtTokens(stats.outputTokens, stats),
            fmtSubscription(stats.cost, stats, { short: true }) + unknownCostSuffix(stats.cost, stats.unknownCostCalls),
          ]);
        }

        console.log(table.toString());
        const s = data.summary;
        const blockedSuffix = s.blockedCalls ? `, ${s.blockedCalls} blocked` : '';
        console.log(chalk.bold(`\nTotal: ${usdTotal(data.summary.totalCost, data.summary.unpricedCalls, data.summary.unknownTokenCalls, data.summary)}`) +
          chalk.gray(` (${s.successCalls} ok, ${s.errorCalls} errors${blockedSuffix})`));
        if (s.unknownTokenCalls) {
          console.log(chalk.gray(`${s.unknownTokenCalls} call${s.unknownTokenCalls === 1 ? '' : 's'} without token count (web provider): not in the token columns or the cost total.`));
        }

        if (s.ttftSamples !== undefined) {
          const ttft = (label: string, p50?: number, p95?: number, samples?: number) =>
            `${label} p50/p95: ${samples ? `${p50}/${p95} ms (n=${samples})` : 'n/a'}`;
          console.log(chalk.gray([ttft('First token', s.ttftMedianMs, s.ttftP95Ms, s.ttftSamples),
            ...(s.answerTtftSamples !== undefined ? [ttft('First answer token', s.answerTtftMedianMs, s.answerTtftP95Ms, s.answerTtftSamples)] : [])].join('  |  ')));
        }

        const left = s.unknownCacheCalls ? ` (${s.unknownCacheCalls} call${s.unknownCacheCalls === 1 ? '' : 's'} without cache data not included)` : '';
        console.log(chalk.gray(`Prompt cache — read: ${fmtCache(s.cachedInputTokens)}  |  written: ${fmtCache(s.cacheCreationInputTokens)}  |  input not cached: ${fmtCache(s.uncachedInputTokens)}${left}`));

        const breakdown: string[] = [];
        if (s.completionCalls !== undefined) breakdown.push(`completion: ${s.completionCalls} calls / ${fmtSubscription(s.completionCost, { subscriptionCalls: s.completionSubscriptionCalls, subscriptionOnly: s.completionSubscriptionOnly }) + unknownCostSuffix(s.completionCost, s.completionUnknownCostCalls)}`);
        if (s.routingCalls !== undefined) breakdown.push(`routing decisions: ${s.routingCalls} calls / ${fmtSubscription(s.routingCost, { subscriptionCalls: s.routingSubscriptionCalls, subscriptionOnly: s.routingSubscriptionOnly }) + unknownCostSuffix(s.routingCost, s.routingUnknownCostCalls)}`);
        if (s.guardrailCalls !== undefined) breakdown.push(`guardrail: ${s.guardrailCalls} calls / ${fmtSubscription(s.guardrailCost, { subscriptionCalls: s.guardrailSubscriptionCalls, subscriptionOnly: s.guardrailSubscriptionOnly }) + unknownCostSuffix(s.guardrailCost, s.guardrailUnknownCostCalls)}`);
        if (s.blockedCalls) breakdown.push(`blocked: ${s.blockedCalls} calls`);
        if (breakdown.length > 0) console.log(chalk.gray(`Breakdown — ${breakdown.join('  |  ')}`));
        const cs = s.cacheSwitch;
        if (cs && (cs.switches > 0 || opts.cacheSwitch)) {
          // Model changes: cached context written again on the new model (ROUT-1108). Unknown values print as n/a.
          const tokens = (n: number, unknown: number) => `${n.toLocaleString('en-US')} tokens${unknown ? ` (${unknown} without count)` : ''}`;
          console.log(chalk.gray(`Model changes — ${cs.switches} calls, ${tokens(cs.rewrittenTokens, cs.unknownTokenSwitches)} rewritten in cache, ${cs.cost === null ? 'cost n/a' : `cost ${fmtUsd(cs.cost, 6)}`}${cs.unpricedSwitches ? ` (${cs.unpricedSwitches} without a price)` : ''}  |  uncached input: ${fmtCache(cs.uncachedInputTokens)} tokens`));
        }

        // What `--type` has to choose from in this window (T210): the flag takes
        // six values while most instances only ever serve one or two, and a list
        // of the types actually recorded says which ones are worth passing.
        const types = Object.entries(data.byRequestType ?? {}).sort(([, a], [, b]) => b - a);
        if (types.length > 0) {
          console.log(chalk.gray(`Types — ${types.map(([t, n]) => `${requestTypeLabel(t as RequestType)}: ${n}`).join('  |  ')}`));
        }
        const accessory = AUXILIARY_KINDS.filter(k => data.byAuxiliary?.[k]);
        if (accessory.length > 0) {
          console.log(chalk.gray(`Accessory — ${accessory.map(k => `${auxiliaryKindLabel(k)}: ${data.byAuxiliary![k]}`).join('  |  ')}`));
        }
        await printCacheQuota(data.cacheQuota, data.deletedModelIds);
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  cmd.command('quota-consumption')
    .description('Show the tokens consumed on quota models per hour, router and router token, with the router alerts')
    .addHelpText('after', `
Examples:
  # Today (UTC), also as \`routerly usage quota-consumption\`
  routerly report quota-consumption

  # This week, one router
  routerly report quota-consumption --period weekly --router my-api

  # A chosen range
  routerly report quota-consumption --period custom --from 2026-12-01 --to 2026-12-03

Hours are UTC. Cache read and cache write tokens are part of the input tokens.
The alert of a router is set with \`routerly router edit <router> --quota-alert --quota-alert-tokens <n>\`.
`)
    .option('--period <period>', 'Period: daily | weekly | monthly | all | custom', 'daily')
    .option('--from <date>', 'Start date of a custom period (YYYY-MM-DD or ISO time)')
    .option('--to <date>', 'End date of a custom period (YYYY-MM-DD or ISO time)')
    .option('--router <name|id>', 'Filter by router name or ID')
    .option('--token <id>', 'Filter rows and totals by router token ID (comma-separated for several)')
    .option('--experiment <id>', 'Filter by experiment ID: the calls made with its token (comma-separated for several)')
    .option('--json', 'Output as JSON')
    .action(async (opts: { period: string; from?: string; to?: string; router?: string; token?: string; experiment?: string; json?: boolean }) => {
      try {
        const params = new URLSearchParams({ period: opts.period });
        if (opts.from) params.set('from', opts.from);
        if (opts.to) params.set('to', opts.to);
        if (opts.router) params.set('routerId', await resolveRouterId(opts.router));
        if (opts.token) params.set('tokenIds', opts.token);
        if (opts.experiment) params.set('experimentIds', opts.experiment);

        const data = await api<QuotaConsumptionResponse>('GET', `/api/usage/quota-consumption?${params.toString()}`);

        if (opts.json) { console.log(JSON.stringify(data, null, 2)); return; }

        const names = data.rows.length > 0 || data.alerts.length > 0 ? await routerNames() : new Map<string, string>();
        const name = (id: string) => names.get(id) ?? id;
        if (data.rows.length === 0) {
          // Calls that cannot be classified may have drawn on a quota: «no calls» would not be true.
          console.log(chalk.yellow(data.unclassifiedCalls > 0
            ? `Consumption on quota models unknown for period: ${opts.period}`
            : `No calls on quota models for period: ${opts.period}`));
          if (data.unclassifiedCalls === 0) printEmptyHints(opts.period, opts.router);
        } else {
          console.log(chalk.bold(`\nTokens on quota models — ${opts.period.toUpperCase()}\n`));
          const table = new Table({
            head: ['Hour (UTC)', 'Router', 'Token', 'Calls', 'Input tokens', 'Cache read', 'Cache write', 'Output tokens'].map(h => chalk.cyan(h)),
          });
          for (const row of data.rows) {
            const gone = (id: string, deleted?: true) => (deleted ? `${id} (deleted)` : id);
            table.push([row.hour.slice(0, 16).replace('T', ' '), gone(name(row.routerId), row.routerDeleted), row.tokenId ? gone(row.tokenId, row.tokenDeleted) : '-', row.calls, ...quotaTokenCells(row)]);
          }
          table.push([chalk.bold('Total'), '', '', data.totals.calls, ...quotaTokenCells(data.totals)]);
          console.log(table.toString());
        }
        if (data.totals.unknownTokenCalls > 0) {
          console.log(chalk.gray(`${data.totals.unknownTokenCalls} call${data.totals.unknownTokenCalls === 1 ? '' : 's'} without token count: not in the token columns.`));
        }
        if (data.unclassifiedCalls > 0) {
          console.log(chalk.yellow(`${data.unclassifiedCalls} call${data.unclassifiedCalls === 1 ? '' : 's'} of a deleted model or connection cannot be classified: not in these sums.`));
        }
        if (data.alerts.length > 0) {
          console.log(chalk.bold('\nAlerts (current hour)'));
          for (const alert of data.alerts) console.log(quotaAlertLine(alert, name(alert.routerId)));
        }
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  cmd.command('calls')
    .description('Show last N call records')
    .addHelpText('after', `
Examples:
  # Show the last 20 calls (default)
  routerly report calls

  # Show the last 50 calls
  routerly report calls --limit 50

  # Show the last 100 calls for a specific router
  routerly report calls --limit 100 --router my-api

  # Only image generation calls
  routerly report calls --type image

  # Only the permission classifier requests
  routerly report calls --auxiliary classifier

  # Only the calls a guardrail made
  routerly report calls --caller guardrail

  # Only the traffic that came in on one router token
  routerly report calls --token 3f2b1c4d-...

  # Calls of one hour (a date-time without zone is UTC; a bare date covers the whole day)
  routerly report calls --from 2026-12-01T10:00:00Z --to 2026-12-01T11:00:00Z
`)
    .option('--limit <n>', 'Number of records to show', '20')
    .option('--router <name|id>', 'Filter by router name or ID')
    .option('--type <type>', `Filter by request type: ${REQUEST_TYPES.join(' | ')}`, parseRequestType)
    .option(...AUXILIARY_OPTION, parseAuxiliary)
    .option('--caller <caller>', `Filter by who made the call: ${CALL_TYPES.join(' | ')}`, parseCallType)
    .option('--token <id>', 'Filter by router token ID (comma-separated for several)')
    .option('--experiment <id>', 'Filter by experiment ID: the calls made with its token (comma-separated for several)')
    .option('--status <list>', 'Only failed calls with these HTTP statuses, comma-separated (e.g. 429,503); unknown = failed with no recorded status')
    .option('--from <iso>', 'Only calls from this instant, ISO 8601 (e.g. 2026-12-01T10:00:00Z; a date-time without zone is UTC)')
    .option('--to <iso>', 'Only calls up to this instant, ISO 8601')
    .option('--json', 'Output the records as JSON (includes callConfig)')
    .action(async (opts: { limit: string; router?: string; type?: string; auxiliary?: string; caller?: string; token?: string; experiment?: string; status?: string; from?: string; to?: string; json?: boolean }) => {
      try {
        for (const [flag, value] of [['--from', opts.from], ['--to', opts.to]] as const) {
          if (value !== undefined && Number.isNaN(Date.parse(value))) throw new Error(`${flag} must be an ISO 8601 date or date-time, got: ${value}`);
        }
        const params = new URLSearchParams(opts.from || opts.to ? { period: 'custom' } : { period: 'all' });
        if (opts.from) params.set('from', opts.from);
        if (opts.to) params.set('to', opts.to);
        if (opts.router) params.set('routerId', await resolveRouterId(opts.router));
        if (opts.type) params.set('requestType', opts.type);
        if (opts.auxiliary) params.set('auxiliary', opts.auxiliary);
        if (opts.caller) params.set('callType', opts.caller);
        if (opts.token) params.set('tokenIds', opts.token);
        if (opts.experiment) params.set('experimentIds', opts.experiment);
        if (opts.status) params.set('status', opts.status);

        const data = await api<UsageResponse>('GET', `/api/usage?${params.toString()}`);
        const limited = data.records.slice(0, parseInt(opts.limit, 10));
        if (opts.json) {
          console.log(JSON.stringify(limited, null, 2));
          return;
        }

        const table = new Table({
          head: ['Timestamp', 'Router', 'Token', 'Model', 'Type', 'Caller', 'In tokens', 'Cache read', 'Cache write', 'Out tokens', 'Cost', 'Latency', 'Call config', 'HTTP', 'Outcome'].map(h => chalk.cyan(h)),
        });

        // The service already applies the filters to in-flight requests (type and caller leave them out).
        for (const f of data.inFlight ?? []) {
          const then = (f.routing?.models ?? []).filter(m => m !== f.modelId);
          const model = [
            `${f.modelId ?? '-'}${f.routedBy === 'exception' ? ' (exception)' : ''}`,
            ...(then.length > 0 ? [chalk.dim(`then: ${then.join(', ')}`)] : []),
            ...(f.summaryCached !== undefined ? [chalk.dim(f.summaryCached ? 'summary: cached' : 'summary: computed')] : []),
          ].join('\n');
          table.push([
            new Date(f.timestamp).toLocaleString(), (f.routerId ?? '-').slice(0, 8), f.tokenId ? f.tokenId.slice(0, 8) : '-', model, `-${auxiliaryMark(f.auxiliary)}`, '-',
            '-', '-', '-', '-', '-', `${f.elapsedMs}ms`, '-', '-', chalk.yellow('pending'),
          ]);
        }

        // Read when a call of the page may come from an experiment: one that says so, or one known only by its token.
        const labels = opts.experiment || limited.some(r => r.experimentId || r.tokenId) ? await experimentLabels() : null;
        for (const r of limited) {
          const experimentId = r.experimentId ?? (r.tokenId ? labels?.byToken.get(r.tokenId) : undefined);
          const unread = forwardedUnreadText(r.forwardedUnread);
          const outcome = (r.outcome === 'success' ? chalk.green(r.outcome) : chalk.red(r.outcome)) + (unread ? `\n${chalk.yellow(unread)}` : '');
          table.push([
            new Date(r.timestamp).toLocaleString(),
            [r.routerId.slice(0, 8), ...(experimentId ? [chalk.dim(experimentLine(experimentId, r.experimentVariantId, labels))] : [])].join('\n'),
            // Records written before tokenId existed carry no caller token.
            r.tokenId ? r.tokenId.slice(0, 8) : '-',
            [r.routedBy === 'exception' ? `${r.modelId} (exception)` : r.modelId, ...cacheSwitchLines(r.cacheSwitch)].join('\n'),
            // Records written before requestType existed were all chat calls.
            `${requestTypeLabel((r.requestType ?? 'chat') as RequestType)}${auxiliaryMark(r.auxiliary)}`,
            // Same for callType: back then everything tracked was a completion.
            r.purpose ? `${r.callType} (${r.purpose})` : r.callType ?? 'completion',
            r.tokensUnknown ? 'n/a' : r.inputTokens,
            r.cachedInputTokens ?? 'n/a',
            r.cacheCreationInputTokens ?? 'n/a',
            r.tokensUnknown ? 'n/a' : r.outputTokens,
            fmtSubscription(r.cost, recordSubscription(r), { short: true }),
            `${r.latencyMs}ms`,
            // Same configuration the dashboard shows; '-' when no call configuration applied.
            appliedCallConfigText(r.callConfig),
            httpStatusCell(r),
            outcome,
          ]);
        }

        console.log(table.toString());
        // The total of every call the filters match, not only the rows listed above (RLY-775).
        const s = data.summary;
        if (s?.totalCalls) {
          console.log(chalk.bold(`\nTotal: ${usdTotal(s.totalCost, s.unpricedCalls, s.unknownTokenCalls, s)}`) +
            chalk.gray(` (over ${s.totalCalls} ${s.totalCalls === 1 ? 'call' : 'calls'} matching the filters)`));
        }
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  // ── report leaderboard ──
  cmd.command('leaderboard')
    .description('Show model performance leaderboard')
    .option('--period <period>', 'Period: daily | weekly | monthly', 'weekly')
    .option('--router <name|id>', 'Filter by router name or ID')
    .option('--json', 'Output as JSON')
    .action(async (opts: { period: string; router?: string; json?: boolean }) => {
      try {
        const params = new URLSearchParams({ period: opts.period });
        if (opts.router) params.set('routerId', await resolveRouterId(opts.router));

        const data = await api<Array<{
          modelId: string;
          provider: string;
          totalRequests: number;
          successRate: number;
          avgLatencyMs: number;
          /** Null when no call of the model has a known price (RLY-775). */
          avgCostPer1kTokens: number | null;
          totalCost: number | null;
          unknownCostCalls?: number;
          subscriptionCalls?: number;
          subscriptionOnly?: boolean;
        }>>('GET', `/api/leaderboard?${params.toString()}`);

        if (opts.json) { console.log(JSON.stringify(data, null, 2)); return; }

        if (data.length === 0) {
          console.log(chalk.yellow('No leaderboard data for this period.'));
          return;
        }

        console.log(chalk.bold(`\nModel leaderboard — ${opts.period.toUpperCase()}\n`));
        const table = new Table({
          head: ['Rank', 'Model', 'Provider', 'Requests', 'Success%', 'Avg latency', 'Cost/1K tokens', 'Total cost'].map(h => chalk.cyan(h)),
        });

        data.forEach((row, i) => {
          const rank = i === 0 ? chalk.yellow('★ 1') : String(i + 1);
          table.push([
            rank,
            row.modelId,
            row.provider,
            row.totalRequests,
            `${(row.successRate * 100).toFixed(1)}%`,
            `${row.avgLatencyMs}ms`,
            row.subscriptionOnly && row.subscriptionCalls ? fmtSubscription(null, row, { short: true })
              : row.avgCostPer1kTokens == null ? 'n/a' : `$${row.avgCostPer1kTokens.toFixed(4)}`,
            fmtSubscription(row.totalCost, row, { short: true }) + unknownCostSuffix(row.totalCost, row.unknownCostCalls),
          ]);
        });
        console.log(table.toString());
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  // ── report sessions ──
  cmd.command('sessions')
    .description('Show usage sessions')
    .option('--router <name|id>', 'Filter by router name or ID')
    .option('--limit <n>', 'Number of sessions to show', '20')
    .option('--json', 'Output as JSON')
    .action(async (opts: { router?: string; limit: string; json?: boolean }) => {
      try {
        const params = new URLSearchParams({ limit: opts.limit });
        if (opts.router) params.set('routerId', await resolveRouterId(opts.router));

        const res = await api<{
          sessions: Array<{
            sessionId: string;
            routerId: string;
            requests: number;
            /** Null when no successful call of the session has a known price (RLY-775). */
            totalCost: number | null;
            unknownCostCalls?: number;
            subscriptionCalls?: number;
            subscriptionOnly?: boolean;
            firstSeen: string;
          }>;
          nextCursor?: string;
        }>('GET', `/api/sessions?${params.toString()}`);
        const data = res.sessions;

        if (opts.json) { console.log(JSON.stringify(data, null, 2)); return; }

        if (data.length === 0) {
          console.log(chalk.yellow('No sessions found.'));
          return;
        }

        const table = new Table({
          head: ['Session ID', 'Router', 'Requests', 'Total cost', 'Started at'].map(h => chalk.cyan(h)),
        });

        for (const s of data) {
          table.push([
            chalk.gray(s.sessionId.slice(0, 12) + '…'),
            s.routerId.slice(0, 12),
            s.requests,
            fmtSubscription(s.totalCost, s, { short: true }) + unknownCostSuffix(s.totalCost, s.unknownCostCalls),
            new Date(s.firstSeen).toLocaleString(),
          ]);
        }
        console.log(table.toString());
        if (res.nextCursor) console.log(chalk.gray('More sessions available; raise --limit to see them.'));
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  // ── report call-config ── (ROUT-841)
  cmd.command('call-config <id>')
    .description('Show how the call configuration decided one call: each policy, its answer and proposal, the values sent')
    .option('--json', 'Output the trace entry details as JSON')
    .addHelpText('after', `
Examples:
  routerly report call-config 3f2b1c4d-...
  routerly report call-config 3f2b1c4d-... --json
`)
    .action(async (id: string, opts: { json?: boolean }) => {
      try {
        const rec = await api<{ callConfig?: AppliedCallConfig; trace?: { message: string; details?: unknown }[] }>('GET', `/api/usage/${encodeURIComponent(id)}`);
        const trace = rec.trace ?? [];
        const entry = trace.find(e => e.message === 'router:call-config');
        // Provider compat decisions of this call (ROUT-1057, ROUT-1127, ROUT-1046), and why.
        const compat = trace.filter(e => COMPAT_MESSAGES.includes(e.message));
        if (opts.json) { console.log(JSON.stringify({ applied: rec.callConfig ?? null, decision: entry?.details ?? null, compat: compat.map(e => e.details ?? null) }, null, 2)); return; }
        for (const e of compat) console.log(compatTraceLine(e.details, e.message));
        if (!entry) {
          if (compat.length === 0) console.log(chalk.yellow('No call configuration decision on this call (off for its router, or trace not available).'));
          return;
        }
        for (const line of callConfigTraceLines(entry.details)) console.log(line);
        if (rec.callConfig) console.log(`Sent to the model: ${appliedCallConfigText(rec.callConfig)}`);
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  // ── report call ── (ROUT-1103)
  cmd.command('call <id>')
    .description('Summarize one call: what was asked, what was chosen and why, how it went and what it cost (record id or trace id; needs report:read)')
    .option('--json', 'Output the summary computed by the service as JSON')
    .addHelpText('after', `
Examples:
  routerly report call 3f2b1c4d-...
  routerly report call 3f2b1c4d-... --json
`)
    .action(async (id: string, opts: { json?: boolean }) => {
      try {
        const rec = await api<{ summary?: CallSummary; outcome?: string; errorStatus?: number; routingMemory?: RoutingMemoryStat; cachedInputTokens?: number }>('GET', `/api/usage/${encodeURIComponent(id)}`);
        if (!rec.summary) { console.error(chalk.red('The service returned no summary: update the service to 0.6.2 or later.')); process.exit(1); }
        if (opts.json) { console.log(JSON.stringify(rec.summary, null, 2)); return; }
        // The variant's router by name when the caller may read routers (ROUT-1304); the id otherwise.
        const routers = rec.summary.experiment ? await routerNames() : new Map<string, string>();
        for (const line of callSummaryLines(rec.summary, routers)) console.log(line);
        // A routing call of Routerly's own carries its memory on its own record (ROUT-1301); the request lists it per routing call.
        if (rec.routingMemory) console.log(`  ${routingMemoryText(rec.routingMemory, rec.cachedInputTokens)}`);
        if (rec.errorStatus !== undefined) console.log(`HTTP status: ${rec.errorStatus}`);
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  // ── report tool-loop ── (ROUT-1075)
  cmd.command('tool-loop <id>')
    .description('Show what happened to the model of a task on one tool step: kept, released, fallback or failed, with the task fingerprint (needs report:read)')
    .option('--json', 'Output the trace events as JSON')
    .addHelpText('after', `
Examples:
  routerly report tool-loop 3f2b1c4d-...
  routerly report tool-loop 3f2b1c4d-... --json
`)
    .action(async (id: string, opts: { json?: boolean }) => {
      try {
        const rec = await api<{ trace?: ToolLoopTraceEntry[] }>('GET', `/api/usage/${encodeURIComponent(id)}`);
        const events = (rec.trace ?? []).filter(isToolLoopEvent);
        if (opts.json) { console.log(JSON.stringify(events.map(e => ({ message: e.message, details: e.details, ...(e.router ? { router: e.router } : {}) })), null, 2)); return; }
        if (events.length === 0) {
          console.log(chalk.yellow('No tool loop event on this call (option off for its router, first step of a task, or trace not available).'));
          return;
        }
        for (const e of events) console.log(toolLoopLine(e));
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  // ── report promotion-guard ── (ROUT-1067)
  cmd.command('promotion-guard <id>')
    .description('Show which models one call left out for costing more than the model it asked for')
    .option('--json', 'Output the trace entry details as JSON')
    .addHelpText('after', `
Examples:
  routerly report promotion-guard 3f2b1c4d-...
  routerly report promotion-guard 3f2b1c4d-... --json
`)
    .action(async (id: string, opts: { json?: boolean }) => {
      try {
        const rec = await api<{ trace?: TraceLine[] }>('GET', `/api/usage/${encodeURIComponent(id)}`);
        const entries = promotionGuardEntries(rec.trace);
        if (opts.json) { console.log(JSON.stringify(entries, null, 2)); return; }
        if (entries.length === 0) {
          console.log(chalk.yellow('No price ceiling entry on this call (nothing was left out, the router does not inhibit costlier models, or trace not available).'));
          return;
        }
        for (const line of promotionGuardLines(entries)) console.log(line);
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  // ── report trace-content ── (ROUT-439)
  cmd.command('trace-content <id>')
    .description('Show the captured prompt/response text of a request, phase by phase; a streamed answer is shown recomposed as one object, its chunks with --chunks (needs trace:read; capture must be on for the router)')
    .option('--chunks', 'Also list the stream chunks each step kept, with order and arrival time')
    .option('--json', 'Output as JSON')
    .addHelpText('after', `
Examples:
  routerly report trace-content 3f2b1c4d-...
  routerly report trace-content 3f2b1c4d-... --chunks
  routerly report trace-content 3f2b1c4d-... --json
`)
    .action(async (id: string, opts: { json?: boolean; chunks?: boolean }) => {
      try {
        const rec = await api<{ trace?: { phase?: string; message: string; details?: Record<string, unknown>; content?: Record<string, unknown>; router?: { id: string; name: string } }[] }>('GET', `/api/usage/${encodeURIComponent(id)}`);
        const steps = (rec.trace ?? []).filter(e => e.content);
        if (opts.json) { console.log(JSON.stringify(steps, null, 2)); return; }
        if (steps.length === 0) {
          console.log(chalk.yellow('No captured text for this request (capture off, text expired or deleted, or trace:read missing).'));
          return;
        }
        // Like the dashboard (ROUT-945): a candidate's snapshot is compared with the last snapshot
        // of the previous candidate only when that one carries no router, so fallbacks do not show as changes.
        let previous: string | undefined;
        let previousRouter: string | undefined;
        let previousPlain: string | undefined;
        for (const e of steps) {
          // The chunks carry arrival times: they are listed apart and left out of the comparison (ROUT-892).
          const { chunks, chunksTotal, ...shown } = e.content as { chunks?: { at: number; data: string }[]; chunksTotal?: number };
          const body = JSON.stringify(shown, null, 2);
          const isSnapshot = e.message.startsWith('content:');
          const router = e.router?.id;
          const base = previousRouter && router && previousRouter !== router ? previousPlain : previous;
          const note = isSnapshot && base !== undefined ? (base === body ? chalk.gray('  (unchanged)') : chalk.yellow('  (changed since previous step)')) : '';
          const routerNote = e.router?.name ? `  router: ${e.router.name}` : '';
          const cutNote = e.details?.interrupted === true ? chalk.yellow('  (stream interrupted: partial answer)') : '';
          console.log(chalk.bold(`\n${e.phase ?? '-'}  ${e.message}`) + routerNote + note + cutNote);
          console.log(body);
          if (chunks?.length) {
            const count = chunksTotal ? `${chunks.length} of ${chunksTotal}` : `${chunks.length}`;
            console.log(chalk.gray(`${count} stream chunks kept${opts.chunks ? '' : ' (--chunks to list them)'}`));
            if (opts.chunks) chunks.forEach((c, i) => console.log(`#${i + 1}  +${c.at} ms  ${c.data}`));
          }
          if (isSnapshot) {
            previous = body;
            previousRouter = router;
            if (!router) previousPlain = body;
          }
        }
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  // ── report trace-content-delete ── (ROUT-439)
  cmd.command('trace-content-delete')
    .description('Delete captured prompt/response text from stored traces (needs trace:capture)')
    .option('--router <name|id>', 'Only the traces of this router')
    .option('--trace <id>', 'Only this trace id')
    .addHelpText('after', `
Examples:
  routerly report trace-content-delete
  routerly report trace-content-delete --router my-api
`)
    .action(async (opts: { router?: string; trace?: string }) => {
      try {
        const params = new URLSearchParams();
        if (opts.router) params.set('routerId', await resolveRouterId(opts.router));
        if (opts.trace) params.set('traceId', opts.trace);
        const res = await api<{ removed: number }>('DELETE', `/api/traces/content${params.size ? `?${params.toString()}` : ''}`);
        console.log(chalk.green(`✓ Captured text deleted from ${res.removed} record(s).`));
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  // ── report timeline ──
  cmd.command('timeline [id]')
    .description('Show each client request as one ordered sequence of events (routing, guardrail, attempts, MCP calls, proxy routes)')
    .addHelpText('after', `
Examples:
  # The latest requests this month
  routerly report timeline

  # Requests where an attempt failed
  routerly report timeline --kind attempt --outcome error

  # MCP tool calls for one router, as JSON
  routerly report timeline --kind mcp --router my-api --json

  # One request in detail (id from the first column): the events, then each fallback decision
  # (onto a quota model too), each time the reasoning mode was turned off, each compactor
  # rewrite of a cached prefix and each optimizer step skipped to keep the prompt cache
  routerly report timeline 3f2b1c4d-...
`)
    .option('--period <period>', 'Period: daily | weekly | monthly | all', 'monthly')
    .option('--router <name|id>', 'Filter by router name or ID')
    .option('--session-id <id>', 'Filter by session ID')
    .option('--token <id>', 'Filter by router token ID (comma-separated for several)')
    .option('--experiment <id>', 'Filter by experiment ID: the calls made with its token (comma-separated for several)')
    .option('--end-user <id>', 'Filter by end-user ID')
    .option('--model <id>', 'Only requests that used this model (comma-separated for several)')
    .option('--type <type>', `Filter by request type: ${REQUEST_TYPES.join(' | ')}`, parseRequestType)
    .option(...AUXILIARY_OPTION, parseAuxiliary)
    .option('--tag <key=value>', 'Filter by tag (key=value)')
    .option('--kind <kind>', `Only requests holding this kind of event: ${TIMELINE_EVENT_KINDS.join(' | ')}`, parseTimelineKind)
    .option('--outcome <outcome>', 'Filter by outcome: success | error | blocked | timeout | budget_exceeded')
    .option('--limit <n>', 'Number of requests to show', '20')
    .option('--json', 'Output as JSON')
    .action(async (id: string | undefined, opts: { period: string; router?: string; sessionId?: string; token?: string; experiment?: string; endUser?: string; model?: string; type?: string; auxiliary?: string; tag?: string; kind?: string; outcome?: string; limit: string; json?: boolean }) => {
      try {
        if (id) {
          const group = await api<TimelineGroup>('GET', `/api/timeline/${encodeURIComponent(id)}`);
          if (opts.json) { console.log(JSON.stringify(group, null, 2)); return; }

          console.log(chalk.bold(`\nRequest ${group.id}\n`));
          console.log(chalk.gray('Outcome:  ') + colorOutcome(group.outcome)
            + (fallbackLabel(group) ? chalk.yellow(`  (${fallbackLabel(group)}, ${group.attempts} attempts)`) : '')
            + (group.clientAborted ? chalk.yellow('  (client disconnected)') : ''));
          console.log(chalk.gray('Started:  ') + new Date(group.startedAt).toLocaleString() + chalk.gray(`  (${group.durationMs}ms)`));
          for (const [label, value] of [['Router:   ', group.routerId], ['Token:    ', group.tokenId], ['Session:  ', group.sessionId], ['End user: ', group.endUserId], ['User:     ', group.userId]] as const) {
            if (value) console.log(chalk.gray(label) + value);
          }
          if (group.auxiliary) console.log(chalk.gray('Accessory:') + ` ${auxiliaryKindLabel(group.auxiliary)}`);
          const sum = group.summary;
          console.log(chalk.gray('Cost:     ') + (onlyActivity(group) ? '-'
            : fmtSubscription(group.cost, group) + unknownCostSuffix(group.cost, group.unknownCostCalls ?? sum?.unpricedCalls)));
          if (sum) {
            console.log(chalk.gray('Calls:    ') + `${sum.calls} (${sum.succeeded} succeeded, ${sum.failed} failed, ${sum.blocked} blocked)`);
            if (sum.models.length > 0) console.log(chalk.gray('Models:   ') + sum.models.join(', '));
            if (sum.tokens.calls > 0) {
              console.log(chalk.gray('Tokens:   ') + `input ${fmtTokens(sum.tokens.inputTokens, sum.tokens)} · cached ${sum.tokens.cachedInputTokens.toLocaleString()} · output ${fmtTokens(sum.tokens.outputTokens, sum.tokens)}`);
            }
          }
          console.log(printTimelineEvents(group.events));
          for (const line of requestTraceLines(group.events)) console.log(line);
          return;
        }

        const params = new URLSearchParams({ period: opts.period, pageSize: String(Math.min(200, Math.max(1, parseInt(opts.limit, 10) || 20))) });
        if (opts.router) params.set('routerId', await resolveRouterId(opts.router));
        if (opts.sessionId) params.set('sessionId', opts.sessionId);
        if (opts.endUser) params.set('endUserId', opts.endUser);
        if (opts.token) params.set('tokenIds', opts.token);
        if (opts.experiment) params.set('experimentIds', opts.experiment);
        if (opts.model) params.set('modelIds', opts.model);
        if (opts.type) params.set('requestType', opts.type);
        if (opts.auxiliary) params.set('auxiliary', opts.auxiliary);
        if (opts.tag) {
          const eq = opts.tag.indexOf('=');
          if (eq > 0 && eq < opts.tag.length - 1) params.set(`tag[${opts.tag.slice(0, eq)}]`, opts.tag.slice(eq + 1));
        }
        if (opts.kind) params.set('kind', opts.kind);
        if (opts.outcome) params.set('outcome', opts.outcome);

        const data = await api<TimelineResponse>('GET', `/api/timeline?${params.toString()}`);

        if (opts.json) { console.log(JSON.stringify(data, null, 2)); return; }

        if (data.groups.length === 0 && (data.inFlight ?? []).length === 0) {
          console.log(chalk.yellow(`No timeline entries for period: ${opts.period}`));
          return;
        }

        const table = new Table({
          head: ['Started', 'Id', 'Router', 'Events', 'Attempts', 'Duration', 'Cost', 'Outcome'].map(h => chalk.cyan(h)),
        });
        // Requests still being served come first, with the step they are at; cost and outcome are not known yet.
        for (const f of data.inFlight ?? []) {
          table.push([
            new Date(f.timestamp).toLocaleString(), f.traceId, f.routerId ? f.routerId.slice(0, 8) : '-',
            `${f.modelId ?? '-'}${auxiliaryMark(f.auxiliary)}`, f.attempts > 0 ? String(f.attempts) : '-', `${f.elapsedMs}ms`, '-', chalk.yellow(`in progress (${f.stage})`),
          ]);
        }
        for (const g of data.groups) {
          const kinds = new Map<string, number>();
          for (const e of g.events) kinds.set(e.kind, (kinds.get(e.kind) ?? 0) + 1);
          const unread = forwardedUnreadText(g.events.find(e => e.forwardedUnread)?.forwardedUnread);
          table.push([
            new Date(g.startedAt).toLocaleString(),
            g.id,
            g.routerId ? g.routerId.slice(0, 8) : '-',
            [...kinds].map(([k, n]) => (n > 1 ? `${k} x${n}` : k)).join(', ') + auxiliaryMark(g.auxiliary),
            fallbackLabel(g) ? chalk.yellow(`${g.attempts} (${fallbackLabel(g)})`) : String(g.attempts),
            `${g.durationMs}ms`,
            onlyActivity(g) ? '-' : fmtSubscription(g.cost, g, { short: true }) + unknownCostSuffix(g.cost, g.unknownCostCalls),
            colorOutcome(g.outcome) + (g.clientAborted ? chalk.yellow(' (client disconnected)') : '') + (unread ? `\n${chalk.yellow(unread)}` : ''),
          ]);
        }
        console.log(table.toString());
        // MCP / proxy activity is listed and counted as events, never as model requests (ROUT-588).
        const activity = (data.totals.eventsByKind.mcp ?? 0) + (data.totals.eventsByKind.proxy ?? 0);
        console.log(chalk.gray(`${data.totals.requests ?? data.totals.groups} requests, ${data.totals.events} events`
          + (activity > 0 ? ` (${activity} MCP/proxy not counted as requests)` : '')
          + `, ${usdTotal(data.totals.cost, data.totals.unpricedCalls, data.totals.unknownTokenCalls, data.totals)}`
          + (data.pagination.totalRecords > data.groups.length ? ` (showing ${data.groups.length}; raise --limit to see more)` : '')));
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  // ── report savings ──
  cmd.command('savings')
    .description('Show what routing, the prompt cache, the optimizers and the compactor saved')
    .addHelpText('after', `
Examples:
  # This month's saving across every router
  routerly report savings

  # One router, all time
  routerly report savings --router my-api --period all

  # Break the saving down over time
  routerly report savings --trend

  # Pipe the raw savings block
  routerly report savings --json
`)
    .option('--period <period>', 'Period: daily | weekly | monthly | all', 'monthly')
    .option('--router <name|id>', 'Filter by router name or ID')
    .option('--type <type>', `Filter by request type: ${REQUEST_TYPES.join(' | ')}`, parseRequestType)
    .option(...AUXILIARY_OPTION, parseAuxiliary)
    .option('--trend', 'Break the saving down per hour (daily period) or per day')
    .option('--json', 'Output as JSON')
    .action(async (opts: { period: string; router?: string; type?: string; auxiliary?: string; trend?: boolean; json?: boolean }) => {
      try {
        const params = new URLSearchParams({ period: opts.period, savings: '1' });
        if (opts.trend) params.set('series', '1');
        if (opts.router) params.set('routerId', await resolveRouterId(opts.router));
        if (opts.type) params.set('requestType', opts.type);
        if (opts.auxiliary) params.set('auxiliary', opts.auxiliary);

        const data = await api<UsageResponse>('GET', `/api/usage?${params.toString()}`);
        const savings = data.savings;

        // `--trend` adds the series next to the savings fields rather than
        // replacing them, so a script reading the block keeps working.
        if (opts.json) {
          const payload = opts.trend ? { ...savings, series: data.series ?? null } : savings ?? null;
          console.log(JSON.stringify(payload, null, 2));
          return;
        }

        if (!savings || savings.comparedCalls === 0) {
          console.log(chalk.yellow(`No comparable calls for period: ${opts.period}`));
          if (data.summary.totalCalls === 0) printEmptyHints(opts.period, opts.router);
          return;
        }

        console.log(chalk.bold(`\nSavings report — ${opts.period.toUpperCase()}\n`));
        console.log(chalk.gray('Compared calls: ') + savings.comparedCalls);
        console.log(chalk.gray('Actual cost:    ') + `${fmtUsd(savings.comparedCost, 6)}`);
        console.log(chalk.gray('Tokens:         ') +
          `${savings.comparedInputTokens.toLocaleString()} in / ${savings.comparedOutputTokens.toLocaleString()} out`);
        if (savings.cache.inputTokens > 0) {
          console.log(chalk.gray('Prompt cache:   ') +
            `${savings.cache.inputTokens.toLocaleString()} tokens served from cache, ${fmtUsd(savings.cache.cost ?? 0, 6)} saved`);
        }

        if (savings.baselines.length === 0) {
          console.log(chalk.yellow('\nNo target model to compare against.'));
        } else {
          console.log(chalk.bold('\nIf everything had gone to one model'));
          const table = new Table({
            head: ['Model', 'Would cost', 'Saved', 'Saved %', 'Tokens saved'].map(h => chalk.cyan(h)),
          });
          for (const b of savings.baselines) {
            const saved = b.costDelta >= 0 ? chalk.green(fmtUsd(b.costDelta, 6)) : chalk.red(`-${fmtUsd(Math.abs(b.costDelta), 6)}`);
            table.push([
              b.modelId, fmtUsd(b.cost, 6), saved, `${b.costDeltaPercent.toFixed(1)}%`,
              b.tokenDelta.toLocaleString(),
            ]);
          }
          console.log(table.toString());
          printSavingsRange(savings);
        }

        if (savings.optimizers.length > 0) {
          console.log(chalk.bold('\nWhat the optimizers removed'));
          const table = new Table({
            head: ['ID', 'Name', 'Calls changed', 'Tokens saved', 'Cost saved', 'Rolled back'].map(h => chalk.cyan(h)),
          });
          for (const o of savings.optimizers) {
            table.push([
              o.id,
              optimizerLabel(o.id),
              String(o.calls),
              o.tokensSaved.toLocaleString(),
              fmtUsd(o.costSaved, 6),
              o.rolledBack > 0 ? chalk.yellow(String(o.rolledBack)) : '0',
            ]);
          }
          console.log(table.toString());
        }

        const compactor = savings.compactor;
        if (compactor && (compactor.calls > 0 || compactor.summaryCostUsd > 0 || (compactor.cacheRewrites ?? 0) > 0)) {
          console.log(chalk.bold('\nWhat the compactor did'));
          console.log(chalk.gray('Calls compacted: ') + compactor.calls);
          console.log(chalk.gray('Tokens saved:    ') + `${compactor.tokensSaved.toLocaleString()} (estimated, before/after compaction)`);
          console.log(chalk.gray('Summary cost:    ') + `${fmtUsd(compactor.summaryCostUsd, 6)}`);
          // Absent on a service older than ROUT-1069.
          if (compactor.cacheRewrites !== undefined) {
            console.log(chalk.gray('Cache rewrites:  ') + `${compactor.cacheRewrites} (compactions that dropped a provider's cached prefix)`);
          }
        }

        if (opts.trend) printSavingsTrend(data.series);

        console.log(chalk.gray('\nCosts are the observed tokens repriced at each model\'s rates.'));
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  return cmd;
}
