import type { TFunction } from 'i18next';
import type { AuditEntry, Limit, Model, Profile, RedactedChannel, Router } from '../api';
import { fmtLimit, LIMIT_METRIC_OPTIONS } from '../components/LimitRowsEditor';
import { policyLabel } from '../components/RoutingPoliciesEditor';
import { OPTIMIZER_CATALOG, PRICE_WINDOW_DAYS, type OptimizerId } from '@routerly/shared';
import { profileLabel } from './profiles';

/** One changed top-level field of a configuration write, as the service records it (ROUT-1204). */
export interface FieldChange { field: string; before?: unknown; after?: unknown; redacted?: boolean }

/** One line of the "Field / Before / After" table: words, never JSON. */
export interface ChangeRow { key: string; field: string; before: string; after: string }

export type ChangeScope = 'router' | 'profile' | 'settings';

/**
 * What the words need from the rest of the product. A list that is `undefined` was not read (the user has no
 * permission, or it is still loading): ids then stay ids and nothing is marked as removed.
 */
export interface ChangeContext {
  t: TFunction;
  lang: string;
  scope: ChangeScope;
  models?: Pick<Model, 'id' | 'name'>[] | undefined;
  profiles?: Pick<Profile, 'id' | 'label' | 'builtin'>[] | undefined;
  routers?: Pick<Router, 'id' | 'name'>[] | undefined;
  channels?: RedactedChannel[] | undefined;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Configuration writes record their changes under these actions; the first part says what the entry is about. */
export function changeScope(action: string): ChangeScope {
  if (action.startsWith('settings:')) return 'settings';
  if (action.startsWith('profile:')) return 'profile';
  return 'router';
}

/** "timeoutMs" -> "Timeout ms": only for a key the catalogs have no label for. */
function humanize(key: string): string {
  const words = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[-_]+/g, ' ').trim().toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function fieldLabel(t: TFunction, scope: ChangeScope, field: string): string {
  return t(`audit.fields.${scope}.${field}`, { defaultValue: t(`audit.fields.sub.${field}`, { defaultValue: humanize(field) }) });
}

const subLabel = (t: TFunction, key: string): string => t(`audit.fields.sub.${key}`, { defaultValue: humanize(key) });

const MODEL_KEYS = new Set(['modelId', 'model', 'routingModelId', 'modelIds', 'fallbackRoutingModelIds', 'fallbackModelIds',
  'summaryModelId', 'summaryFallbackModelIds', 'targetModelId', 'embeddingModelId']);
const PROFILE_KEYS = new Set(['routingProfileId', 'optimizerProfileId', 'securityProfileId', 'profileId']);
/** Keys that identify an element of a list of objects, strongest first. */
const ITEM_KEYS = ['id', 'modelId', 'routerId', 'userId', 'type', 'name', 'label'] as const;

const removed = (t: TFunction, id: string) => `${id} ${t('audit.value.removed')}`;

function modelName(ctx: ChangeContext, id: string): string {
  if (!ctx.models) return id;
  return ctx.models.find(m => m.id === id)?.name ?? removed(ctx.t, id);
}
function profileName(ctx: ChangeContext, id: string): string {
  if (id === 'custom') return ctx.t('profiles.list.custom');
  if (!ctx.profiles) return id;
  const p = ctx.profiles.find(x => x.id === id);
  return p ? profileLabel(ctx.t, p) : removed(ctx.t, id);
}
function routerName(ctx: ChangeContext, id: string): string {
  if (!ctx.routers) return id;
  return ctx.routers.find(r => r.id === id)?.name ?? removed(ctx.t, id);
}
function channelName(ctx: ChangeContext, id: string): string {
  if (!ctx.channels) return id;
  const c = ctx.channels.find(x => x['id'] === id);
  return c ? String(c['name'] ?? id) : removed(ctx.t, id);
}

const UNITS: Record<string, string> = { Ms: 'millisecond', Hours: 'hour', Days: 'day', Seconds: 'second', Minutes: 'minute' };

/** Number with its unit, from the key: `timeoutMs` 30000 reads "30 sec". The unit comes from the browser's locale data. */
function number(ctx: ChangeContext, key: string, n: number): string {
  const suffix = Object.keys(UNITS).find(s => key.endsWith(s));
  try {
    if (suffix === 'Ms') {
      if (n >= 3_600_000) return new Intl.NumberFormat(ctx.lang, { style: 'unit', unit: 'hour', unitDisplay: 'short', maximumFractionDigits: 1 }).format(n / 3_600_000);
      if (n >= 60_000) return new Intl.NumberFormat(ctx.lang, { style: 'unit', unit: 'minute', unitDisplay: 'short', maximumFractionDigits: 1 }).format(n / 60_000);
      if (n >= 1000) return new Intl.NumberFormat(ctx.lang, { style: 'unit', unit: 'second', unitDisplay: 'short', maximumFractionDigits: 2 }).format(n / 1000);
      return new Intl.NumberFormat(ctx.lang, { style: 'unit', unit: 'millisecond', unitDisplay: 'short' }).format(n);
    }
    if (suffix) return new Intl.NumberFormat(ctx.lang, { style: 'unit', unit: UNITS[suffix]!, unitDisplay: 'short' }).format(n);
    return new Intl.NumberFormat(ctx.lang).format(n);
  } catch { return String(n); }
}

type Words = (ctx: ChangeContext, v: string) => string;
const keyed = (key: (v: string) => string): Words => (ctx, v) => ctx.t(key(v), { defaultValue: v });
const under = (prefix: string): Words => keyed(v => `${prefix}.${v}`);
const level = under('callConfig.tier');
const clientValue = keyed(v => (v === 'override' ? 'callConfig.apply.override' : `audit.values.clientValue.${v}`));
const source = under('privacy.source');

/**
 * Fields whose value is one of a fixed set of words, in the words the pages that edit them use. Looked up by the raw
 * keys that lead to the value (list positions left out), the longest tail first: `value` or `type` alone mean nothing.
 */
const VALUE_WORDS: Record<string, Words> = {
  metric: keyed(v => (v === 'provider_units' ? 'models.form.limits.providerUnits' : v === 'context_tokens' ? 'models.form.tiers.metricContextTokens' : `common.limitRows.metric.${v}`)),
  windowType: keyed(v => (v === 'session' ? 'models.form.limits.windowSession' : v === 'days' ? 'models.form.limits.windowDays' : `common.limitRows.windowType.${v}`)),
  period: under('common.limitRows.period'),
  rollingUnit: under('common.limitRows.rollingUnit'),
  scope: keyed(v => (v === 'global' ? 'models.form.limits.global' : 'audit.fields.sub.routerId')),
  days: (ctx, v) => {
    const i = (PRICE_WINDOW_DAYS as readonly string[]).indexOf(v);
    // 1 January 2024 was a Monday, the first of PRICE_WINDOW_DAYS.
    return i < 0 ? v : new Intl.DateTimeFormat(ctx.lang, { weekday: 'long', timeZone: 'UTC' }).format(Date.UTC(2024, 0, 1 + i));
  },
  limitsMode: keyed(v => `routers.token.edit.limitsMode${v.charAt(0).toUpperCase()}${v.slice(1)}`),
  selector: keyed(v => `profiles.form.selector.${v === 'weighted-random' ? 'weightedRandom' : v}`),
  rankingAlgorithm: keyed(v => `common.rankingAlgorithm.options.${v}.label`),
  fallbackStrategy: under('audit.values.fallbackStrategy'),
  serveWith: under('audit.values.serveWith'),
  logLevel: under('audit.values.logLevel'),
  mode: under('audit.values.mode'),
  'compactor.mode': under('routers.compactor.modes'),
  // Policy settings: the call configuration, inertia and decision policies each have a `mode` with its own words.
  'config.mode': keyed(v => (v === 'always' || v === 'savings' ? `common.routingPolicies.inertia.modes.${v}`
    : v === 'models' || v === 'intents' ? `common.routingPolicies.settings.mode${v === 'models' ? 'Models' : 'Intents'}`
      : `audit.values.configMode.${v}`)),
  onExhausted: keyed(v => `common.routingPolicies.quotaFirst.${v === 'last-resort' ? 'exclude' : v}`),
  kinds: under('common.routingPolicies.windowPacing.kind'),
  'clientValues.effort': clientValue,
  'clientValues.verbosity': clientValue,
  'clientValues.maxOutputTokens': clientValue,
  effort: level,
  verbosity: level,
  thinkingLevel: level,
  kind: keyed(v => (['routing', 'optimizer', 'security'].includes(v) ? `routers.layout.tabs.${v}` : `routers.general.kind.${v}.label`)),
  'policies.type': (ctx, v) => policyLabel(ctx.t, v),
  'callConfig.policies.type': under('callConfig.policies.type'),
  'compactor.policies.id': keyed(v => `routers.compactor.policy.${v}.label`),
  // Technical names, the same the optimizer editor shows.
  'steps.id': (_ctx, v) => OPTIMIZER_CATALOG[v as OptimizerId]?.label ?? v,
  'rules.type': under('common.securityRules.ruleType'),
  target: keyed(v => (v === 'both' ? 'audit.values.target.both' : `common.securityRules.side.${v}`)),
  entities: under('common.securityRules.piiEntity'),
  'retention.value': under('privacy.value.retention'),
  'training.value': under('privacy.value.training'),
  'retention.source': source,
  'training.source': source,
  'region.source': source,
  'declared.unit': keyed(v => `connections.form.quota.unit_${v}`),
  // Any other `source` stays as written: a free word is never looked up as a key.
  source: (ctx, v) => (v === 'catalog' ? ctx.t('models.form.capabilities.catalog') : v),
  'rewrite.backend': (_ctx, v) => (v === 'llm' ? 'LLM' : v),
  'rewrite.intensity': under('routers.rewrite.intensities'),
  reasoningOutput: under('routers.general.form.reasoningOutputChoice'),
  rotation: under('audit.values.rotation'),
  stickyKey: under('audit.values.stickyKey'),
};

function wordsFor(path: string[]): Words | undefined {
  for (let n = 3; n > 0; n--) {
    const words = VALUE_WORDS[path.slice(-n).join('.')];
    if (words) return words;
  }
  return undefined;
}

/** A value on its own (not an object, not a list of objects) in the words of the product. */
function scalar(ctx: ChangeContext, path: string[], v: unknown): string {
  const { t } = ctx;
  const key = path[path.length - 1]!;
  if (v === null || v === undefined || v === '') return t('audit.value.notSet');
  if (typeof v === 'boolean') return t(v ? 'audit.value.yes' : 'audit.value.no');
  if (typeof v === 'number') return number(ctx, key, v);
  if (typeof v !== 'string') return String(v);
  if (MODEL_KEYS.has(key)) return modelName(ctx, v);
  if (PROFILE_KEYS.has(key)) return profileName(ctx, v);
  if (key === 'routerId' || key === 'routerIds') return routerName(ctx, v);
  if (key === 'channels') return channelName(ctx, v);
  // Only a word is looked up: a free text (URL, name) must never be read as a key path.
  return /^[\w-]+$/.test(v) ? wordsFor(path)?.(ctx, v) ?? v : v;
}

/** Elements of a list of objects are told apart by their id; a list of anything else is one value. */
function itemKey(item: unknown): string | undefined {
  if (!isObj(item)) return undefined;
  for (const k of ITEM_KEYS) if (typeof item[k] === 'string' && item[k]) return item[k] as string;
  return undefined;
}

/** What an element is called in its list: the name of what it points at, or the word its key stands for. */
function itemName(ctx: ChangeContext, path: string[], item: unknown, key: string): string {
  const field = isObj(item) ? ITEM_KEYS.find(k => item[k] === key) : undefined;
  return field ? scalar(ctx, [...path, field], key) : key;
}

const isKeyedList = (v: unknown): v is Obj[] => Array.isArray(v) && v.length > 0 && v.every(i => itemKey(i) !== undefined);

/** Text of a list: the elements one after another, in order (the order is the weight). */
function listText(ctx: ChangeContext, path: string[], list: unknown[]): string {
  if (list.length === 0) return ctx.t('audit.value.none');
  if (isKeyedList(list)) return list.map(i => itemName(ctx, path, i, itemKey(i)!)).join(', ');
  return list.map(i => valueText(ctx, path, i)).join(list.some(isObj) ? '; ' : ', ');
}

const PLAIN_LIMIT_KEYS = new Set(['metric', 'windowType', 'period', 'rollingAmount', 'rollingUnit', 'value']);
/** A limit `fmtLimit` can say in full: one of its metrics, a period or rolling window, no other field. */
const isPlainLimit = (v: Obj) => LIMIT_METRIC_OPTIONS.some(o => o.value === v['metric'])
  && (v['windowType'] === 'period' || v['windowType'] === 'rolling') && Object.keys(v).every(k => PLAIN_LIMIT_KEYS.has(k));

/** A value inside a list element. An object has nothing to be called by (a limit, a price tier): every field is written. */
function valueText(ctx: ChangeContext, path: string[], v: unknown): string {
  if (Array.isArray(v)) return listText(ctx, path, v);
  if (!isObj(v)) return scalar(ctx, path, v);
  if (isPlainLimit(v)) return fmtLimit(ctx.t, v as unknown as Limit);
  return Object.entries(v).map(([k, x]) => `${subLabel(ctx.t, k)}: ${valueText(ctx, [...path, k], x)}`).join(', ');
}

/** `labels` is what the Field column reads, `path` the raw keys that lead to the value. */
function walk(ctx: ChangeContext, labels: string[], path: string[], before: unknown, after: unknown, out: ChangeRow[]): void {
  if (same(before, after)) return;
  const label = labels.join(' › ');
  const push = (b: string, a: string) => out.push({ key: `${label}#${out.length}`, field: label, before: b, after: a });

  if ((isObj(before) || before == null) && (isObj(after) || after == null) && (isObj(before) || isObj(after))) {
    const b = (before ?? {}) as Obj;
    const a = (after ?? {}) as Obj;
    for (const k of new Set([...Object.keys(b), ...Object.keys(a)])) walk(ctx, [...labels, subLabel(ctx.t, k)], [...path, k], b[k], a[k], out);
    return;
  }
  const bl = Array.isArray(before) ? before : before == null ? [] : undefined;
  const al = Array.isArray(after) ? after : after == null ? [] : undefined;
  if (bl && al && (isKeyedList(bl) || isKeyedList(al)) && [...bl, ...al].every(i => itemKey(i) !== undefined)) {
    const bk = bl.map(i => itemKey(i)!);
    const ak = al.map(i => itemKey(i)!);
    // Added, removed or moved elements: one line with the list before and after, in order.
    if (!same(bk, ak)) push(listText(ctx, path, bl), listText(ctx, path, al));
    for (const k of ak) {
      const bi = bl.find(i => itemKey(i) === k);
      const ai = al.find(i => itemKey(i) === k);
      if (bi && ai && !same(bi, ai)) walk(ctx, [...labels, itemName(ctx, path, ai, k)], path, bi, ai, out);
    }
    return;
  }
  if (bl && al) { push(listText(ctx, path, bl), listText(ctx, path, al)); return; }
  const side = (v: unknown) => (Array.isArray(v) ? listText(ctx, path, v) : isObj(v) ? ctx.t('audit.value.complex') : scalar(ctx, path, v));
  push(side(before), side(after));
}

/** The table of a change: one line per field (or per changed part of a field), Field / Before / After. */
export function describeChanges(changes: FieldChange[], ctx: ChangeContext): ChangeRow[] {
  const out: ChangeRow[] = [];
  for (const c of changes) {
    const label = fieldLabel(ctx.t, ctx.scope, c.field);
    if (c.redacted) { const v = ctx.t('audit.value.notRecorded'); out.push({ key: `${c.field}#${out.length}`, field: label, before: v, after: v }); continue; }
    walk(ctx, [label], [c.field], c.before, c.after, out);
  }
  return out;
}

export const changesOf = (entry: Pick<AuditEntry, 'details'>): FieldChange[] | undefined => {
  const c = entry.details?.['changes'];
  return Array.isArray(c) ? (c as FieldChange[]) : undefined;
};

const CONFIG_ACTIONS = new Set(['router:update', 'router:profiles:update', 'profile:update', 'settings:update']);
export const isConfigAction = (action: string): boolean => CONFIG_ACTIONS.has(action);

const SUMMARY_FIELDS = 4;

/** Details column: what was changed in a sentence; other entries list their plain facts. Never raw JSON. */
export function entrySummary(entry: Pick<AuditEntry, 'action' | 'details'>, t: TFunction): string {
  const changes = changesOf(entry);
  const scope = changeScope(entry.action);
  if (changes && changes.length > 0) {
    const names = [...new Set(changes.map(c => fieldLabel(t, scope, c.field)))];
    return names.length > SUMMARY_FIELDS
      ? t('audit.summary.changedMore', { fields: names.slice(0, SUMMARY_FIELDS).join(', '), count: names.length - SUMMARY_FIELDS })
      : t('audit.summary.changed', { fields: names.join(', ') });
  }
  if (isConfigAction(entry.action)) return t('audit.summary.noChanges');
  const d = entry.details;
  if (!d) return '';
  const facts = Object.entries(d)
    .filter(([, v]) => ['string', 'number', 'boolean'].includes(typeof v))
    .slice(0, 3)
    .map(([k, v]) => `${subLabel(t, k)}: ${typeof v === 'boolean' ? t(v ? 'audit.value.yes' : 'audit.value.no') : String(v)}`);
  return facts.join(', ');
}
