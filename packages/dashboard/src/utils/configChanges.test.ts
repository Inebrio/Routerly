import { describe, it, expect } from 'vitest';
import i18n from '../i18n';
import { describeChanges, entrySummary, changeScope, type ChangeContext } from './configChanges';

const t = i18n.t.bind(i18n) as ChangeContext['t'];
const base = { t, lang: 'en', scope: 'router' } as const satisfies Partial<ChangeContext>;
const health = t('common.routingPolicies.labels.health');
const cheapest = t('common.routingPolicies.labels.cheapest');
const models = [{ id: 'm1', name: 'GPT Fast' }, { id: 'm2', name: 'Claude Deep' }];
const rows = (changes: Parameters<typeof describeChanges>[0], ctx: Partial<ChangeContext> = {}) => describeChanges(changes, { ...base, ...ctx });

describe('describeChanges', () => {
  it('writes yes/no, units and not set in words', () => {
    expect(rows([{ field: 'timeoutMs', before: 30000, after: 90000 }, { field: 'autoRouting', before: true, after: false }, { field: 'description', after: 'hi' }]).map(r => [r.field, r.before, r.after])).toEqual([
      ['Timeout', '30 sec', '1.5 min'],
      ['Auto routing', 'Yes', 'No'],
      ['Description', 'Not set', 'hi'],
    ]);
  });

  it('names models and marks one that is gone as removed; ids stay ids without the model list', () => {
    const change = [{ field: 'routingModelId', before: 'm1', after: 'gone' }];
    expect(rows(change, { models })[0]).toMatchObject({ before: 'GPT Fast', after: 'gone (removed)' });
    expect(rows(change)[0]).toMatchObject({ before: 'm1', after: 'gone' });
  });

  it('writes a plain limit as the pages that edit limits do, so a changed value is visible', () => {
    const limit = { metric: 'cost', windowType: 'period', period: 'monthly' };
    const [r] = rows([{ field: 'limits', before: [{ ...limit, value: 999 }], after: [{ ...limit, value: 700 }] }]);
    expect(r).toMatchObject({ before: '$999.00, monthly', after: '$700.00, monthly' });
  });

  it('writes every window kind of a limit and nested limits of a router model in words', () => {
    const r = rows([{ field: 'models', before: [{ modelId: 'm1' }], after: [{ modelId: 'm1', limits: [
      { metric: 'provider_units', windowType: 'session', sessionHours: 5, value: 10, scope: 'global' },
      { metric: 'calls', windowType: 'rolling', rollingAmount: 2, rollingUnit: 'hour', value: 3 },
      { metric: 'calls', windowType: 'period', period: 'daily', value: 4, unitsPerCall: 2 },
    ] }] }], { models });
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ field: 'Models › GPT Fast › Limits', before: 'None' });
    expect(r[0]!.after).toBe('Metric: Provider units, Window type: Session (hours from first use), Session length (hours): 5 hr, Value: 10, Scope: all routers; '
      + '3 calls every 2 hours; Metric: Calls, Window type: Period, Period: Daily, Value: 4, Units per call: 2');
    expect(r[0]!.after).not.toContain('Changed');
  });

  it('shows a list of models in order and what was added or removed', () => {
    const r = rows([{ field: 'models', before: [{ modelId: 'm1' }], after: [{ modelId: 'm1' }, { modelId: 'm2' }] }], { models });
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ field: 'Models', before: 'GPT Fast', after: 'GPT Fast, Claude Deep' });
  });

  it('labels policies and lists only the sub-items that changed', () => {
    const before = [{ type: 'health', enabled: true, config: { threshold: 3, window: 5 } }, { type: 'cheapest', enabled: true }];
    const after = [{ type: 'health', enabled: false, config: { threshold: 4, window: 5 } }, { type: 'cheapest', enabled: true }];
    const r = rows([{ field: 'policies', before, after }]);
    expect(r.map(x => [x.field, x.before, x.after])).toEqual([
      [`Policies › ${health} › Enabled`, 'Yes', 'No'],
      [`Policies › ${health} › Settings › Threshold`, '3', '4'],
    ]);
  });

  it('shows a reordered policy list as one line with the labels in order', () => {
    const a = { type: 'health', enabled: true }; const b = { type: 'cheapest', enabled: true };
    const r = rows([{ field: 'policies', before: [a, b], after: [b, a] }]);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ before: `${health}, ${cheapest}`, after: `${cheapest}, ${health}` });
  });

  it('expands a nested object into its changed parts only', () => {
    const r = rows([{ field: 'guardrails', before: { detectInjection: false, rules: [] }, after: { detectInjection: true, rules: [] } }]);
    expect(r.map(x => [x.field, x.before, x.after])).toEqual([['Guardrails › Detect prompt injection', 'No', 'Yes']]);
  });

  it('names a profile by its label, Custom for the router own configuration, and removed when gone', () => {
    const profiles = [{ id: 'p1', label: 'Team profile', builtin: false }];
    const r = rows([{ field: 'routingProfileId', before: 'p1', after: 'custom' }, { field: 'securityProfileId', before: 'p9', after: null }], { profiles });
    expect(r.map(x => [x.before, x.after])).toEqual([['Team profile', 'Custom'], ['p9 (removed)', 'Not set']]);
  });

  it('names notification channels only when the list was readable', () => {
    const change = [{ field: 'notifications', before: { channels: ['c1'] }, after: { channels: ['c1', 'c2'] } }];
    expect(rows(change, { channels: [{ id: 'c1', provider: 'smtp', name: 'Ops mail' }, { id: 'c2', provider: 'webhook', name: 'Pager' }] })[0]).toMatchObject({ before: 'Ops mail', after: 'Ops mail, Pager' });
    expect(rows(change)[0]).toMatchObject({ before: 'c1', after: 'c1, c2' });
  });

  it('says a redacted value was not recorded and never prints a value', () => {
    expect(rows([{ field: 'notifications', redacted: true }], { scope: 'settings' })[0]).toEqual(expect.objectContaining({ field: 'Notifications', before: 'Value not recorded', after: 'Value not recorded' }));
  });

  it('humanizes a field no catalog knows and never prints JSON', () => {
    const r = rows([{ field: 'someNewField', before: { a: 1 }, after: { a: 2 } }]);
    expect(r[0]!.field).toBe('Some new field › A');
    expect(r.map(x => x.before + x.after).join('')).not.toMatch(/[{}[\]"]/);
  });

  it('labels a router kind with the same words as the router form', () => {
    const ja = i18n.getFixedT('ja') as ChangeContext['t'];
    expect(rows([{ field: 'kind', before: 'router', after: 'orchestrator' }], { t: ja, lang: 'ja' })[0]).toMatchObject({ after: ja('routers.general.kind.orchestrator.label') });
    expect(ja('routers.general.kind.orchestrator.label')).not.toBe('Orchestrator');
  });

  it('does not read a free text as a translation key', () => {
    expect(rows([{ field: 'publicUrl', before: 'https://a.b:8080/x', after: null }], { scope: 'settings' })[0]).toMatchObject({ field: 'Public URL', before: 'https://a.b:8080/x', after: 'Not set' });
  });
});

describe('entrySummary', () => {
  it('is a sentence of the changed fields', () => {
    expect(entrySummary({ action: 'router:update', details: { changes: [{ field: 'timeoutMs' }, { field: 'policies' }] } }, t)).toBe('Changed: Timeout, Policies');
  });
  it('shortens a long list', () => {
    const fields = ['name', 'description', 'timeoutMs', 'policies', 'models'].map(field => ({ field }));
    expect(entrySummary({ action: 'router:update', details: { changes: fields } }, t)).toBe('Changed: Name, Description, Timeout, Policies and 1 more');
  });
  it('says a save without differences changed nothing', () => {
    expect(entrySummary({ action: 'settings:update', details: { id: 'x' } }, t)).toBe('Saved, nothing changed');
  });
  it('lists the plain facts of any other entry, not JSON', () => {
    expect(entrySummary({ action: 'model:create', details: { id: 'm1', nested: { a: 1 }, ok: true } }, t)).toBe('ID: m1, Ok: Yes');
    expect(entrySummary({ action: 'model:create' }, t)).toBe('');
  });
  it('maps the action to its scope', () => {
    expect([changeScope('settings:update'), changeScope('profile:update'), changeScope('router:profiles:update')]).toEqual(['settings', 'profile', 'router']);
  });
});

// ROUT-1311: the import preview shows any exported field, nested ones included, in words.
describe('every exported configuration field has a label', () => {
  const NESTED = `providerId providerName endpoint privacy retention value source verifiedAt expiresAt reference training region
    catalogSync quota header headerMaxAgeSec declared window unit used limit resetsAt declaredAt ttlSec freeWindow weights input
    output cacheRead cacheWrite alertAt quotaBased quotaCost inputPerMillion outputPerMillion connectionId upstreamModelId cost
    cachePerMillion cacheWritePerMillion pricingTiers metric above pricingSchedule days from to timezone contextWindow timeout
    windowType sessionHours periodDays anchorDate period rollingAmount rollingUnit unitsPerCall scope providerWindow capabilities
    tools functionCalling thinking thinkingLevel vision json embedding streaming audio reasoningEffort verbosity decision
    fieldOverrides catalogDefaults stripParams capabilitySources description parentId routerIds kind clientValues effort
    maxOutputTokens tiers low medium high thresholds mediumFromTokens highFromTokens mediumFromOutputTokens
    highFromOutputTokens fixedEffortPerTask baseId steps threshold target patterns embeddingModelId examples allowedTopics
    systemPrompt block log blockMessage useJudgeResponse inject customPatterns outputBufferSize slug candidates models daily
    weekly monthly notifications routingProfileId optimizerProfileId securityProfileId securityEnabled profileId
    optimizersEnabled contextCheck targetPercent summaryModelId summaryFallbackModelIds keep backend intensity maxInputChars
    maxOutputChars maxExtraCostUsd streamBufferMaxChars streamBufferTimeoutMs reasoningOutput tokensPerHour usageAlerts
    quotaRate maxTokensPerHour cacheWrites maxTokensPerMessage match targetModelId rotation stickyKey variants weight judge
    criteria sampleRate minSamplesPerVariant provider intervalSec maxAgeSec historyHours`.split(/\s+/);

  it('none falls back to the humanized key', () => {
    expect(NESTED.filter(k => !i18n.exists(`audit.fields.sub.${k}`))).toEqual([]);
  });

  it('names the routers of a spend group and the models of a fallback', () => {
    const [row] = rows([{ field: 'routerIds', before: [], after: ['r1'] }], { routers: [{ id: 'r1', name: 'Main' }] });
    expect(row).toMatchObject({ before: 'None', after: 'Main' });
    const [m] = rows([{ field: 'summaryModelId', before: 'a', after: 'b' }], { models: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }] });
    expect(m).toMatchObject({ before: 'A', after: 'B' });
  });
});
