import { Command, Option } from 'commander';
import chalk from 'chalk';
import Table from 'cli-table3';
import { api, ApiError } from '../api.js';
import { PRICE_WINDOW_DAYS, THINKING_LEVELS, CAPABILITY_KEYS, MODEL_STATUSES, PROVIDERS, SELECTABLE_KINDS, providersConf, hasPrice, modelKind, normalizeCapabilities } from '@routerly/shared';
import type { EffectiveReasoning, ThinkingLevel, PriceWindow, ModelTestResult, ModelCapabilities, ModelConfig, ConformanceResult, TokenCost, Limit, PricingTier, CatalogField, ModelInstance, ModelUsage } from '@routerly/shared';
import { fmtUsd, fmtSubscription } from '../lib/fmt.js';
import { ceilingNote } from './_limits.js';
import { readPrivacyArg, printPrivacy } from '../lib/privacy.js';
import { connectionNotFound, describeTest, modelStatusText, resolveConnection, routersUsingModel } from '../lib/model-status.js';
import { ask } from '../prompt.js';

const RESETTABLE_FIELDS: readonly CatalogField[] = ['inputPerMillion', 'outputPerMillion', 'cachePerMillion', 'cacheWritePerMillion', 'pricingTiers', 'pricingSchedule', 'contextWindow', 'capabilities'];

/**
 * What a model is for (chat, embedding, decision...). The service answers `kind` (ROUT-1106); a server without it
 * gets the same rule from the upstream id and the capabilities.
 */
const kindOfModel = (m: { id: string; upstreamModelId?: string; capabilities?: ModelCapabilities; kind?: string }): string =>
  m.kind ?? modelKind({ id: m.upstreamModelId ?? (m.id.includes('/') ? m.id.slice(m.id.indexOf('/') + 1) : m.id), capabilities: m.capabilities });

/** Text of each kind an operator picks, for `model show`. */
const KIND_TEXT: Record<string, string> = {
  chat: 'chat model (serves chat requests)',
  embedding: 'embedding model (serves embedding requests; never a chat candidate)',
  decision: 'decision model (answers predefined questions; no chat). Request and response text is sent to the provider.',
};

/** `--kind`: one of chat, embedding, decision (ROUT-1106). */
const kindOption = (description: string) => new Option('--kind <kind>', description).choices([...SELECTABLE_KINDS]);

const cacheText = (v: number | undefined) => (v === undefined ? '' : ` / $${v} cache`);

export function limitWindowLabel(l: Limit): string {
  if (l.windowType === 'period') return String(l.period);
  if (l.windowType === 'session') return `session ${l.sessionHours}h`;
  if (l.windowType === 'days') return `${l.periodDays} days from ${l.anchorDate}`;
  return `rolling ${l.rollingAmount} ${l.rollingUnit}`;
}

export interface LimitStatus { metric: string; window: string; value: number; current: number; remaining: number; resetsAt?: string; source: string; quotaSource?: string; stale?: boolean; scope?: string; reference?: string }

/** Source cell of `model limits`: the real origin when the row has one, `(stale)` when a preferred source had expired. */
function limitSource(r: LimitStatus): string {
  const origin = r.quotaSource ?? r.source;
  return `${r.source === 'provider' ? chalk.green(origin) : origin}${r.stale ? ` ${chalk.yellow('(stale)')}` : ''}`;
}

/** Compact capability summary: declared-true keys as-is, declared-false keys as `!key`; undeclared keys are omitted. */
function capabilitiesLabel(caps: ModelCapabilities | null | undefined): string {
  const c = normalizeCapabilities(caps);
  if (!c) return '';
  return CAPABILITY_KEYS.filter(k => c[k] !== undefined).map(k => (c[k] ? k : chalk.red(`!${k}`))).join(', ');
}

/** Reasoning as the API reads it (`effective`, ROUT-1324); absent on an old service. */
type WithReasoning = { effective?: EffectiveReasoning };

function supportLabel(e: EffectiveReasoning | undefined): string {
  return e?.supported === true ? 'supported' : e?.supported === false ? 'not supported' : 'not detected';
}

/** Compact reasoning summary for `model list`: support, plus the default when it is on. */
function reasoningCell(e: EffectiveReasoning | undefined): string {
  const base = supportLabel(e);
  if (!e?.default) return base;
  return `${base}, default on${e.defaultLevel ? ` (${e.defaultLevel})` : ''}`;
}

function printReasoning(line: (l: string, v: string) => string, e: EffectiveReasoning | undefined): void {
  console.log(line('Reasoning', `${supportLabel(e)}${e && e.origin !== 'unset' ? chalk.gray(` (${e.origin === 'detected' ? 'detected' : 'catalog'})`) : ''}`));
  if (e?.levels) console.log(line('  Levels', e.levels.join(', ')));
  console.log(line('  Default', `${e?.default ? 'on' : 'off'}${e?.defaultLevel ? `, level ${e.defaultLevel}` : ''}${e && e.defaultOrigin !== 'unset' ? chalk.gray(` (${e.defaultOrigin === 'manual' ? 'manual' : 'catalog'})`) : ''}`));
  if (e?.storedIgnored) console.log(chalk.yellow('  The stored default is excluded by the detection and is ignored at runtime.'));
}

/** Parse `--thinking on|off` / `--thinking-level`, checked against the model's reasoning; the service stays the arbiter. */
function mergeThinking(opts: { thinking?: string; thinkingLevel?: string }, caps: ModelCapabilities | undefined, e: EffectiveReasoning | undefined, id: string): ModelCapabilities {
  if (opts.thinking !== undefined && !['on', 'off'].includes(opts.thinking)) { console.error(chalk.red('--thinking: expected on or off')); process.exit(1); }
  if (opts.thinkingLevel !== undefined && !(THINKING_LEVELS as readonly string[]).includes(opts.thinkingLevel)) {
    console.error(chalk.red(`--thinking-level: expected one of ${THINKING_LEVELS.join(', ')}`)); process.exit(1);
  }
  const wantsOn = opts.thinking === 'on' || opts.thinkingLevel !== undefined;
  if (wantsOn && e?.supported === false) {
    console.error(chalk.red(`Model "${id}" does not reason (${e.origin === 'detected' ? 'detected' : 'catalog'}): thinking and thinking level cannot be set.`)); process.exit(1);
  }
  if (opts.thinkingLevel && e?.levels && !e.levels.includes(opts.thinkingLevel as ThinkingLevel)) {
    console.error(chalk.red(`Level "${opts.thinkingLevel}" is not offered by this model (levels: ${e.levels.join(', ')}).`)); process.exit(1);
  }
  if (wantsOn && e?.supported == null) console.error(chalk.yellow(`Reasoning not detected for "${id}": run \`routerly model detect ${id}\` to check it.`));
  // The PUT replaces the stored capabilities: start from the ones read, change only the reasoning keys.
  const base: ModelCapabilities = { ...(normalizeCapabilities(caps) ?? {}) };
  return {
    ...base,
    thinking: opts.thinking ? opts.thinking === 'on' : (e?.default ?? base.thinking === true),
    ...(opts.thinkingLevel ? { thinkingLevel: opts.thinkingLevel as ThinkingLevel } : {}),
  };
}

/**
 * Parse `--capabilities tools,vision=false,streaming`: a bare key means true, `key=false` excludes the
 * model for requests that need it, an empty string clears every declaration. `decision=true` makes the model a decision
 * model (ROUT-1105): it answers the decision questions over chat and is never a chat candidate; `decision=false` turns it back into a chat model.
 * Legacy `functionCalling` is accepted as an alias of `tools`.
 */
export function parseCapabilitiesOpt(raw: string): ModelCapabilities {
  const out: Record<string, boolean> = {};
  for (const part of raw.split(',').map(p => p.trim()).filter(Boolean)) {
    const [key, value = 'true', ...extra] = part.split('=');
    if (!(CAPABILITY_KEYS.includes(key as never) || key === 'functionCalling') || extra.length || !['true', 'false'].includes(value)) {
      console.error(chalk.red(`--capabilities: invalid entry "${part}" (keys: ${CAPABILITY_KEYS.join(', ')}; values: true|false)`));
      process.exit(1);
    }
    out[key!] = value === 'true';
  }
  return normalizeCapabilities(out);
}

function conformanceLabel(c: ConformanceResult | undefined): string {
  if (!c) return chalk.gray('unverified');
  const date = c.verifiedAt.slice(0, 10);
  return c.status === 'conformant' ? chalk.green(`conformant ${date}`) : chalk.yellow(`limited ${date}`);
}

// ─── Interactive wizard helpers ───────────────────────────────────────────────

async function promptLimits(existing: Limit[] = []): Promise<Limit[]> {
  const limits: Limit[] = [...existing];

  const display = () => limits.length === 0
    ? chalk.gray('  (none)')
    : limits.map((l, i) => `  ${i + 1}. ${l.metric} ${limitWindowLabel(l)} ≤ ${l.value}`).join('\n');

   
  while (true) {
    console.log(chalk.bold('\nCurrent limits:'));
    console.log(display());

    const { action } = await ask([{
      type: 'select', name: 'action', message: 'Limits:',
      choices: [
        { name: 'Add a limit', value: 'add' },
        ...(limits.length ? [{ name: 'Remove a limit', value: 'remove' }] : []),
        { name: 'Done', value: 'done' },
      ],
    }]);

    if (action === 'done') break;

    if (action === 'remove') {
      const { idx } = await ask([{
        type: 'select', name: 'idx', message: 'Which limit to remove?',
        choices: limits.map((l, i) => ({ name: `${l.metric} ${limitWindowLabel(l)} ≤ ${l.value}`, value: i })),
      }]);
      limits.splice(idx, 1);
      continue;
    }

    const { metric, windowType } = await ask([
      { type: 'select', name: 'metric', message: 'Metric:', choices: ['cost', 'calls', 'input_tokens', 'output_tokens', 'total_tokens', 'provider_units'] },
      { type: 'select', name: 'windowType', message: 'Window type:', choices: [{ name: 'period (calendar boundary)', value: 'period' }, { name: 'rolling (sliding window)', value: 'rolling' }, { name: 'session (fixed hours from first use)', value: 'session' }, { name: 'days (N-day period from a start date)', value: 'days' }] },
    ]);

    let limitEntry: Limit;
    if (windowType === 'period') {
      const { period } = await ask([
        { type: 'select', name: 'period', message: 'Period:', choices: ['hourly', 'daily', 'weekly', 'monthly', 'yearly'] },
      ]);
      const { value } = await ask([
        { type: 'input', name: 'value', message: `Max ${metric} per ${period}:`, validate: (v: string) => !isNaN(parseFloat(v)) || 'Must be a number' },
      ]);
      limitEntry = { metric, windowType: 'period', period, value: parseFloat(value) };
    } else if (windowType === 'session') {
      const { sessionHours, value } = await ask([
        { type: 'input', name: 'sessionHours', message: 'Session length (hours):', validate: (v: string) => parseFloat(v) > 0 || 'Must be > 0' },
        { type: 'input', name: 'value', message: `Max ${metric} per session:`, validate: (v: string) => parseFloat(v) > 0 || 'Must be > 0' },
      ]);
      limitEntry = { metric, windowType: 'session', sessionHours: parseFloat(sessionHours), value: parseFloat(value) };
    } else if (windowType === 'days') {
      const { periodDays, anchorDate, value } = await ask([
        { type: 'input', name: 'periodDays', message: 'Period length (days):', validate: (v: string) => parseInt(v) > 0 || 'Must be an integer > 0' },
        { type: 'input', name: 'anchorDate', message: 'First period starts (ISO date, e.g. 2026-01-01):', validate: (v: string) => !isNaN(Date.parse(v)) || 'Must be an ISO date' },
        { type: 'input', name: 'value', message: `Max ${metric} per period:`, validate: (v: string) => parseFloat(v) > 0 || 'Must be > 0' },
      ]);
      limitEntry = { metric, windowType: 'days', periodDays: parseInt(periodDays), anchorDate: new Date(anchorDate).toISOString(), value: parseFloat(value) };
    } else {
      const { rollingAmount, rollingUnit, value } = await ask([
        { type: 'input', name: 'rollingAmount', message: 'Window size (number):', validate: (v: string) => !isNaN(parseInt(v)) || 'Must be an integer' },
        { type: 'select', name: 'rollingUnit', message: 'Window unit:', choices: ['second', 'minute', 'hour', 'day', 'week', 'month'] },
        { type: 'input', name: 'value', message: `Max ${metric}:`, validate: (v: string) => !isNaN(parseFloat(v)) || 'Must be a number' },
      ]);
      limitEntry = { metric, windowType: 'rolling', rollingAmount: parseInt(rollingAmount), rollingUnit, value: parseFloat(value) };
    }
    // Provider quotas (subscription windows, premium requests): units, sharing, real data source.
    if (metric === 'provider_units' || windowType === 'session' || windowType === 'days') {
      const q = await ask([
        ...(metric === 'provider_units' ? [{ type: 'input', name: 'unitsPerCall', message: 'Units per call (e.g. premium-request multiplier):', default: '1', validate: (v: string) => parseFloat(v) > 0 || 'Must be > 0' }] : []),
        { type: 'confirm', name: 'global', message: 'Provider quota shared by every router (count across all routers)?', default: true },
        { type: 'input', name: 'providerWindow', message: 'Provider window to read real data from (e.g. unified-5h; balance = prepaid account, cost metric only, value = USD to keep; empty = estimate only):', default: '' },
      ]);
      if (q.unitsPerCall !== undefined) limitEntry.unitsPerCall = parseFloat(q.unitsPerCall);
      if (q.global) limitEntry.scope = 'global';
      const providerWindow = q.providerWindow?.trim();
      if (providerWindow) {
        limitEntry.providerWindow = providerWindow;
        if (providerWindow !== 'balance') {
          const { providerMaxPercent } = await ask([
            { type: 'input', name: 'providerMaxPercent', message: 'Stop at what percentage of this limit (1-100, empty = 100):', default: '', validate: (v: string) => !v.trim() || (Number(v) >= 1 && Number(v) <= 100) || 'Must be between 1 and 100' },
          ]);
          if (providerMaxPercent?.trim()) limitEntry.providerMaxPercent = Number(providerMaxPercent);
        }
      }
    }
    limits.push(limitEntry);
  }
  return limits;
}

async function promptPricingTiers(existing: PricingTier[] = []): Promise<PricingTier[]> {
  const tiers: PricingTier[] = [...existing];

  const display = () => tiers.length === 0
    ? chalk.gray('  (none)')
    : tiers.map((t, i) => `  ${i + 1}. ${t.metric} > ${t.above}: $${t.inputPerMillion}/$${t.outputPerMillion} per 1M`).join('\n');

   
  while (true) {
    console.log(chalk.bold('\nCurrent pricing tiers:'));
    console.log(display());

    const { action } = await ask([{
      type: 'select', name: 'action', message: 'Pricing tiers:',
      choices: [
        { name: 'Add a tier', value: 'add' },
        ...(tiers.length ? [{ name: 'Remove a tier', value: 'remove' }] : []),
        { name: 'Done', value: 'done' },
      ],
    }]);

    if (action === 'done') break;

    if (action === 'remove') {
      const { idx } = await ask([{
        type: 'select', name: 'idx', message: 'Which tier to remove?',
        choices: tiers.map((t, i) => ({ name: `${t.metric} > ${t.above}: $${t.inputPerMillion}/$${t.outputPerMillion}`, value: i })),
      }]);
      tiers.splice(idx, 1);
      continue;
    }

    const answers = await ask([
      { type: 'input', name: 'metric', message: 'Metric (e.g. context_tokens):', default: 'context_tokens' },
      { type: 'input', name: 'above', message: 'Apply when metric exceeds:', validate: (v: string) => !isNaN(parseInt(v)) || 'Must be a number' },
      { type: 'input', name: 'inputPerMillion', message: 'Input price $/1M:', validate: (v: string) => !isNaN(parseFloat(v)) || 'Must be a number' },
      { type: 'input', name: 'outputPerMillion', message: 'Output price $/1M:', validate: (v: string) => !isNaN(parseFloat(v)) || 'Must be a number' },
    ]);
    tiers.push({
      metric: answers.metric,
      above: parseInt(answers.above),
      inputPerMillion: parseFloat(answers.inputPerMillion),
      outputPerMillion: parseFloat(answers.outputPerMillion),
    });
  }
  return tiers;
}

/** One line per window: `night  every day 22:00-24:00 Europe/Rome  $0.1/$0.4`. */
function windowLine(w: PriceWindow): string {
  const days = w.days?.length ? w.days.join(',') : 'every day';
  const cache = w.cachePerMillion !== undefined ? `, cache $${w.cachePerMillion}` : '';
  const tiers = w.pricingTiers?.length ? `, ${w.pricingTiers.length} tier(s)` : '';
  return `${w.label ?? '-'}  ${days} ${w.from}-${w.to} ${w.timezone}  $${w.inputPerMillion}/$${w.outputPerMillion} per 1M${cache}${tiers}`;
}

async function promptPriceWindows(existing: PriceWindow[] = []): Promise<PriceWindow[]> {
  const windows: PriceWindow[] = [...existing];
  while (true) {
    console.log(chalk.bold('\nCurrent price windows:'));
    console.log(windows.length ? windows.map((w, i) => `  ${i + 1}. ${windowLine(w)}`).join('\n') : chalk.gray('  (none)'));
    const { action } = await ask([{
      type: 'select', name: 'action', message: 'Price windows (time-of-day prices):',
      choices: [
        { name: 'Add a window', value: 'add' },
        ...(windows.length ? [{ name: 'Remove a window', value: 'remove' }] : []),
        { name: 'Done', value: 'done' },
      ],
    }]);
    if (action === 'done') break;
    if (action === 'remove') {
      const { idx } = await ask([{ type: 'select', name: 'idx', message: 'Which window to remove?', choices: windows.map((w, i) => ({ name: windowLine(w), value: i })) }]);
      windows.splice(idx, 1);
      continue;
    }
    const num = (v: string) => (v.trim() !== '' && !isNaN(parseFloat(v))) || 'Must be a number';
    const a = await ask([
      { type: 'input', name: 'label', message: 'Label (optional):' },
      { type: 'input', name: 'days', message: `Days (${PRICE_WINDOW_DAYS.join(',')}; empty = every day):` },
      { type: 'input', name: 'from', message: 'From (HH:MM):' },
      { type: 'input', name: 'to', message: 'To (HH:MM, 24:00 allowed):' },
      { type: 'input', name: 'timezone', message: 'Timezone (IANA):', default: Intl.DateTimeFormat().resolvedOptions().timeZone },
      { type: 'input', name: 'inputPerMillion', message: 'Input price $/1M:', validate: num },
      { type: 'input', name: 'outputPerMillion', message: 'Output price $/1M:', validate: num },
      { type: 'input', name: 'cachePerMillion', message: 'Cache read price $/1M (optional):' },
    ]);
    const days = String(a.days ?? '').split(',').map((d: string) => d.trim()).filter(Boolean);
    // The API validates days, times and the timezone and answers with the field: shown as it is on save.
    windows.push({
      ...(a.label ? { label: a.label } : {}),
      ...(days.length ? { days } : {}),
      from: a.from, to: a.to, timezone: a.timezone,
      inputPerMillion: parseFloat(a.inputPerMillion),
      outputPerMillion: parseFloat(a.outputPerMillion),
      ...(String(a.cachePerMillion ?? '').trim() !== '' ? { cachePerMillion: parseFloat(a.cachePerMillion) } : {}),
    } as PriceWindow);
  }
  return windows;
}

/** Price cell of a table: a model without a tracked price says so, it is not a `$0` (free) model; a subscription model says so too (ROUT-1147). */
export const priceCell = (m: { cost?: unknown; billing?: string }, v: number | undefined): string =>
  m.billing === 'subscription' ? chalk.gray(fmtSubscription(v, { subscriptionCalls: 1, subscriptionOnly: true }, { short: true }))
    : m.cost === undefined || m.cost === null ? chalk.gray('untracked') : fmtUsd(v);

/** `--price-untracked` and a price option contradict each other: say so before any request. */
function rejectPriceConflict(opts: { priceUntracked?: boolean; inputPrice?: string; outputPrice?: string; cachePrice?: string; cacheWritePrice?: string; pricingTiersJson?: string; pricingScheduleJson?: string; interactive?: boolean }): void {
  if (!opts.priceUntracked) return;
  const given = ['inputPrice', 'outputPrice', 'cachePrice', 'cacheWritePrice', 'pricingTiersJson', 'pricingScheduleJson'].filter(k => (opts as Record<string, unknown>)[k] !== undefined);
  if (given.length === 0 && !opts.interactive) return;
  console.error(chalk.red('Error: --price-untracked cannot be combined with --input-price, --output-price, --cache-price, --cache-write-price, --pricing-tiers-json, --pricing-schedule-json or --interactive.'));
  process.exit(1);
}

// ─── Known model pricing presets (cost per 1M tokens in USD) ─────────────────
const PRICING_PRESETS: Record<string, TokenCost> = {
  'gpt-4o': { inputPerMillion: 5, outputPerMillion: 15 },
  'gpt-4o-mini': { inputPerMillion: 0.15, outputPerMillion: 0.6 },
  'gpt-4-turbo': { inputPerMillion: 10, outputPerMillion: 30 },
  'gpt-3.5-turbo': { inputPerMillion: 0.5, outputPerMillion: 1.5 },
  'claude-3-5-sonnet-20241022': { inputPerMillion: 3, outputPerMillion: 15 },
  'claude-3-5-haiku-20241022': { inputPerMillion: 1, outputPerMillion: 5 },
  'claude-3-opus-20240229': { inputPerMillion: 15, outputPerMillion: 75 },
  'gemini-1.5-pro': { inputPerMillion: 1.25, outputPerMillion: 5 },
  'gemini-1.5-flash': { inputPerMillion: 0.075, outputPerMillion: 0.3 },
};

/** Parse `--timeout <ms>`: undefined when absent, exits 1 on anything but a non-negative integer. */
function parseTimeoutOpt(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw.trim())) {
    console.error(chalk.red('--timeout: must be a non-negative integer (ms)'));
    process.exit(1);
  }
  return parseInt(raw, 10);
}

/** Resolves --privacy / --clear-privacy to the request value: undefined = unchanged, null = clear. */
function parsePrivacyOpts(opts: { privacy?: string; clearPrivacy?: boolean }): unknown {
  if (opts.privacy !== undefined && opts.clearPrivacy) {
    console.error(chalk.red('--privacy and --clear-privacy are mutually exclusive.'));
    process.exit(1);
  }
  if (opts.clearPrivacy) return null;
  if (opts.privacy === undefined) return undefined;
  try {
    return readPrivacyArg(opts.privacy);
  } catch (err) {
    console.error(chalk.red(`--privacy: ${(err as Error).message}`));
    process.exit(1);
  }
}

export function makeModelCommand(): Command {
  const cmd = new Command('model').description('Manage LLM provider models');

  // ── model list ──
  cmd.command('list')
    .description('List all registered models')
    .option('--connection <idOrLabel>', 'Only the models of this connection')
    .option('--status <status>', `Only models in this state (${MODEL_STATUSES.join('|')}; "enabled" = can receive traffic)`)
    .addOption(kindOption('Only models of this kind'))
    .option('--json', 'Output raw JSON (adds a "status" field)')
    .addHelpText('after', `
Examples:
  routerly model list
  routerly model list --kind embedding
  routerly model list --connection openai --status new --json
`)
    .action(async (opts: { connection?: string; status?: string; kind?: string; json?: boolean }) => {
      try {
        if (opts.status && !(MODEL_STATUSES as readonly string[]).includes(opts.status)) {
          throw new Error(`--status must be one of: ${MODEL_STATUSES.join(', ')}`);
        }
        // The service filters: one rule for what each state means.
        let models = await api<ModelConfig[]>('GET', opts.status ? `/api/models?status=${opts.status}` : '/api/models');
        const conn = opts.connection ? await resolveConnection(opts.connection) : undefined;
        // GET /api/models only ever returns legacy standalone models (no connectionId field).
        // Models migrated to the connection/instance system keep the same id as their
        // ModelInstance, so the owning connection is resolved by matching instance.id === model.id.
        // Best-effort: a caller without connections:read still sees the table, just without this column.
        let connectionByModelId = new Map<string, string>();
        let instanceById = new Map<string, ModelInstance>();
        try {
          const instances = await api<ModelInstance[]>('GET', '/api/instances');
          connectionByModelId = new Map(instances.map(i => [i.id, i.connectionId]));
          instanceById = new Map(instances.map(i => [i.id, i]));
        } catch { /* no connections:read permission or endpoint unavailable — column stays blank */ }

        // Availability flags: the instance wins over the flat model (same rule as `model show`).
        const flagsOf = (m: ModelConfig) => ({ ...(m as ModelConfig & Partial<ModelInstance>), ...instanceById.get(m.id) });
        if (conn) models = models.filter(m => (connectionByModelId.get(m.id) ?? (m as { connectionId?: string }).connectionId) === conn.id);
        if (opts.kind) models = models.filter(m => kindOfModel(flagsOf(m)) === opts.kind);

        if (opts.json) {
          console.log(JSON.stringify(models.map(m => {
            const f = flagsOf(m);
            return {
              ...m,
              connectionId: connectionByModelId.get(m.id) ?? f.connectionId,
              enabled: f.enabled !== false,
              ...(f.isNew !== undefined ? { isNew: f.isNew } : {}),
              ...(f.source !== undefined ? { source: f.source } : {}),
              ...(f.unavailable !== undefined ? { unavailable: f.unavailable } : {}),
              status: modelStatusText(f),
              kind: kindOfModel(f),
            };
          }), null, 2));
          return;
        }
        if (models.length === 0) {
          console.log(chalk.yellow(opts.connection || opts.status || opts.kind
            ? 'No models match the filter.'
            : 'No models registered yet. Use `routerly model add` to add one.'));
          return;
        }

        const table = new Table({
          head: ['ID', 'Provider', 'Type', 'Endpoint', 'Input $/1M', 'Output $/1M', 'Catalog', 'Status', 'Capabilities', 'Reasoning', 'Conformance', 'Connection ID'].map(h => chalk.cyan(h)),
        });
        for (const m of models) {
          const overridden = m.fieldOverrides ? Object.values(m.fieldOverrides).some(Boolean) : false;
          const catalogLabel = overridden
            ? chalk.yellow('partial override')
            : m.catalogDefaults
              ? chalk.green('catalog')
              : '';
          const connectionId = connectionByModelId.get(m.id) ?? chalk.gray('-');
          table.push([m.id, m.provider, kindOfModel(flagsOf(m)), m.endpoint, priceCell(m, m.cost?.inputPerMillion), priceCell(m, m.cost?.outputPerMillion), catalogLabel, modelStatusText(flagsOf(m)), capabilitiesLabel(m.capabilities), reasoningCell((m as WithReasoning).effective), conformanceLabel(m.conformance), connectionId]);
        }
        console.log(table.toString());
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  // ── model show ──
  cmd.command('show <id>')
    .description('Show details for a registered model')
    .option('--json', 'Output raw JSON')
    .addHelpText('after', `
Examples:
  routerly model show gpt-4o
  routerly model show gpt-4o --json
`)
    .action(async (id: string, opts: { json?: boolean }) => {
      let models: ModelConfig[];
      try {
        models = await api<ModelConfig[]>('GET', '/api/models');
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }

      const m = models.find(x => x.id === id);
      if (!m) {
        console.error(chalk.red(`Model "${id}" not found.`));
        process.exit(1);
      }

      if (opts.json) {
        console.log(JSON.stringify(m.capabilities ? { ...m, capabilities: normalizeCapabilities(m.capabilities) } : m, null, 2));
        return;
      }

      const line = (label: string, value: string) =>
        `  ${chalk.bold(label.padEnd(22))} ${value}`;

      console.log(chalk.bold(`\nModel: ${m.id}`));
      console.log(line('Provider', m.provider));
      console.log(line('Status', modelStatusText(m as ModelConfig & Partial<ModelInstance>)));
      const usedBy = await routersUsingModel(m.id);
      if (usedBy.length) console.log(line('Used by routers', usedBy.join(', ')));
      console.log(line('Endpoint', m.endpoint ?? ''));
      if (m.contextWindow) console.log(line('Context window', `${m.contextWindow.toLocaleString()} tokens`));
      if (m.timeout) console.log(line('Timeout', `${m.timeout.toLocaleString()} ms`));
      const caps = capabilitiesLabel(m.capabilities);
      if (caps) console.log(line('Capabilities', caps));
      if (caps && m.catalogDefaults?.capabilities && !m.fieldOverrides?.capabilities) {
        const srcs = m.catalogDefaults.capabilitySources ?? {};
        for (const k of CAPABILITY_KEYS) {
          if (normalizeCapabilities(m.capabilities)?.[k] !== undefined) console.log(line(`  ${k} source`, srcs[k] ?? chalk.gray('not declared')));
        }
      }
      printReasoning(line, (m as WithReasoning).effective);
      const kind = kindOfModel(m);
      console.log(line('Kind', KIND_TEXT[kind] ?? kind));

      console.log(line('Conformance', conformanceLabel(m.conformance)));
      if (m.conformance) {
        const failed = m.conformance.cases.filter(c => c.status === 'fail');
        for (const f of failed) console.log(`    ${chalk.red('fail')} ${f.id}${f.detail ? chalk.gray(` — ${f.detail}`) : ''}`);
      }

      console.log(chalk.bold('\nPricing:'));
      if ((m as { billing?: string }).billing === 'subscription') {
        console.log(line('Input $/1M', priceCell(m, m.cost?.inputPerMillion)));
        console.log(line('Output $/1M', priceCell(m, m.cost?.outputPerMillion)));
        console.log(line('Billing', 'Calls are not billed per token (included in subscription)'));
      } else if (!hasPrice(m)) console.log(line('Price', 'untracked (calls are not priced and not counted in cost limits)'));
      else {
        console.log(line('Input $/1M', fmtUsd(m.cost.inputPerMillion)));
        console.log(line('Output $/1M', fmtUsd(m.cost.outputPerMillion)));
      }
      if (m.cost?.cachePerMillion != null) console.log(line('Cache read $/1M', fmtUsd(m.cost?.cachePerMillion)));
      if (m.cost?.cacheWritePerMillion != null) console.log(line('Cache write $/1M', fmtUsd(m.cost?.cacheWritePerMillion)));

      // Own limits win; otherwise the ones the catalog declares (with their source), like the dashboard.
      const ownLimits = (m as ModelConfig & { limits?: Limit[] }).limits ?? [];
      const catalogLimits = m.catalogDefaults?.limits ?? [];
      const modelLimits = ownLimits.length > 0 ? ownLimits : catalogLimits;
      console.log(chalk.bold(`\nLimits${ownLimits.length === 0 && catalogLimits.length > 0 ? ' (from catalog)' : ''}:`));
      if (modelLimits.length === 0) console.log(line('Limits', '-'));
      for (const l of modelLimits) {
        const ref = ownLimits.length === 0 && l.reference ? chalk.gray(` (${l.reference})`) : '';
        console.log(`  ${l.metric} ${limitWindowLabel(l)} ≤ ${l.metric === 'cost' ? fmtUsd(l.value) : l.value}${ceilingNote(l)}${ref}`);
      }

      // Catalog tracking section
      const overriddenKeys = m.fieldOverrides
        ? (Object.entries(m.fieldOverrides) as [CatalogField, boolean | undefined][]).filter(([, v]) => v).map(([k]) => k)
        : [];

      console.log(chalk.bold('\nPrivacy (own override):'));
      printPrivacy(m.privacy);
      console.log(chalk.bold('\nPrivacy (effective):'));
      printPrivacy(m.effectivePrivacy);
      console.log(chalk.gray('  Your declaration, not a verification. A router with privacy requirements uses it to pick destinations;'));
      console.log(chalk.gray('  see which routers accept this model with: routerly router privacy show <router>'));

      console.log(chalk.bold('\nCatalog tracking:'));
      if (overriddenKeys.length > 0) {
        console.log('  Overridden fields:');
        for (const field of overriddenKeys) {
          const def = m.catalogDefaults?.[field];
          const defStr = def !== undefined
            ? chalk.gray(`(catalog default: ${typeof def === 'number' && (field === 'inputPerMillion' || field === 'outputPerMillion' || field === 'cachePerMillion' || field === 'cacheWritePerMillion') ? fmtUsd(def) : String(def)})`)
            : '';
          console.log(`    ${chalk.yellow(field.padEnd(24))} ${chalk.cyan('Override')} ${defStr}`);
        }
      } else if (m.catalogDefaults) {
        console.log(chalk.green('  Prices: auto-synced from catalog'));
      } else {
        console.log(chalk.gray('  (no catalog tracking)'));
      }
    });

  cmd.command('detect <id>')
    .description('Probe the reasoning support of an Ollama model again (needs model:write)')
    .option('--json', 'Output raw JSON')
    .addHelpText('after', `
Examples:
  routerly model detect ollama/qwen3
`)
    .action(async (id: string, opts: { json?: boolean }) => {
      try {
        const r = await api<{ changed: boolean; detected: unknown; effective: EffectiveReasoning }>('POST', `/api/models/${encodeURIComponent(id)}/detect`);
        if (opts.json) { console.log(JSON.stringify(r, null, 2)); return; }
        console.log(chalk.green(`✓ ${id}: ${supportLabel(r.effective)}${r.effective.levels ? ` (levels ${r.effective.levels.join(', ')})` : ''}${r.changed ? ' - detection updated' : ' - unchanged'}`));
      } catch (err) {
        const status = err instanceof ApiError ? err.status : 0;
        const m = (err as Error).message;
        console.error(chalk.red(status === 403 ? `Permission denied: model:write is required (${m})` : status === 404 ? `Model "${id}" not found.` : `Error: ${m}`));
        process.exit(1);
      }
    });

  cmd.command('conformance <id>')
    .description('Run the provider conformance suite against a model and store the result')
    .option('--json', 'Output raw JSON')
    .addHelpText('after', `
Sends a fixed corpus of real requests (chat, tools, streaming, ...) to the model. Calls are billed by the provider.
Exit code 1 when the model is limited (a case failed).

Examples:
  routerly model conformance gpt-4o
  routerly model conformance gpt-4o --json
`)
    .action(async (id: string, opts: { json?: boolean }) => {
      try {
        const r = await api<ConformanceResult>('POST', `/api/models/${encodeURIComponent(id)}/conformance`);
        if (opts.json) {
          console.log(JSON.stringify(r, null, 2));
        } else {
          const table = new Table({ head: ['Case', 'Result', 'ms', 'Detail'].map(h => chalk.cyan(h)) });
          for (const c of r.cases) {
            const res = c.status === 'pass' ? chalk.green('pass') : c.status === 'fail' ? chalk.red('fail') : chalk.gray('skip');
            table.push([c.id, res, String(c.durationMs), c.detail ?? '']);
          }
          console.log(table.toString());
          console.log(`${id}: ${conformanceLabel(r)}`);
        }
        if (r.status === 'limited') process.exitCode = 1;
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  cmd.command('schedule <id>')
    .description('Show the time-of-day price windows of a model, the price a call pays now and the next price change')
    .option('--json', 'Output raw JSON')
    .addHelpText('after', `
Set or remove the windows with: routerly model edit <id> --pricing-schedule-json '[...]' (or '[]').

Examples:
  routerly model schedule gpt-4o
  routerly model schedule gpt-4o --json
`)
    .action(async (id: string, opts: { json?: boolean }) => {
      try {
        const models = await api<Array<ModelConfig & { currentPrice?: { inputPerMillion: number; outputPerMillion: number; cachePerMillion?: number; window?: string; nextChangeAt?: string; next?: { at: string; inputPerMillion: number; outputPerMillion: number; cachePerMillion?: number; window?: string } } }>>('GET', '/api/models');
        const m = models.find((x) => x.id === id);
        if (!m) { console.error(chalk.red(`Model "${id}" not found.`)); process.exit(1); }
        const windows = m.cost?.pricingSchedule ?? [];
        if (opts.json) { console.log(JSON.stringify({ id, pricingSchedule: windows, currentPrice: m.currentPrice ?? null }, null, 2)); return; }
        if (!m.currentPrice) { console.log(chalk.gray('No price tracked: no windows apply.')); return; }
        if (!windows.length) { console.log(chalk.gray('No price windows: the base price applies at any hour.')); }
        else {
          const table = new Table({ head: ['Label', 'Days', 'From', 'To', 'Timezone', 'Input $/1M', 'Output $/1M', 'Cache $/1M', 'Tiers'].map(h => chalk.cyan(h)) });
          for (const w of windows) table.push([w.label ?? '-', w.days?.join(',') ?? 'every day', w.from, w.to, w.timezone, String(w.inputPerMillion), String(w.outputPerMillion), w.cachePerMillion === undefined ? '-' : String(w.cachePerMillion), String(w.pricingTiers?.length ?? 0)]);
          console.log(table.toString());
        }
        const c = m.currentPrice;
        console.log(`Current price: $${c.inputPerMillion} in / $${c.outputPerMillion} out per 1M${cacheText(c.cachePerMillion)}${c.window ? ` (window: ${c.window})` : ' (base price)'}`);
        console.log(`Next change: ${c.nextChangeAt ?? 'none'}`);
        if (c.next) console.log(`Next price: $${c.next.inputPerMillion} in / $${c.next.outputPerMillion} out per 1M${cacheText(c.next.cachePerMillion)}${c.next.window ? ` (window: ${c.next.window})` : ' (base price)'}`);
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  cmd.command('limits <id>')
    .description('Show remaining quota and reset time of each limit of a model')
    .option('--json', 'Output raw JSON')
    .addHelpText('after', `
Counts successful calls across all routers. Source "estimated" = computed by Routerly from its own
usage records. A limit with providerWindow shows where its value came from: "provider" (the provider's
quota read), "header" (its response headers), "declared" or "measured"; "(stale)" = a preferred source
had expired and a lower one answered.
Limits declared by the provider catalog show their reference (where the value comes from).

Examples:
  routerly model limits claude-sonnet
  routerly model limits claude-sonnet --json
`)
    .action(async (id: string, opts: { json?: boolean }) => {
      try {
        const rows = await api<LimitStatus[]>('GET', `/api/models/${encodeURIComponent(id)}/limits`);
        if (opts.json) { console.log(JSON.stringify(rows, null, 2)); return; }
        if (!rows.length) { console.log(chalk.gray('No limits configured.')); return; }
        const table = new Table({ head: ['Metric', 'Window', 'Used', 'Max', 'Remaining', 'Resets at', 'Source', 'Reference'].map(h => chalk.cyan(h)) });
        for (const r of rows) table.push([r.metric, r.window, String(r.current), String(r.value), r.remaining <= 0 ? chalk.red(String(r.remaining)) : String(r.remaining), r.resetsAt ?? '-', limitSource(r), r.reference ?? '-']);
        console.log(table.toString());
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  cmd.command('test [ids...]')
    .description('Probe models with a minimal request and report whether they answer, with a readable reason when not')
    .option('--connection <idOrLabel>', 'Test every model of this connection that a router can use')
    .option('--json', 'Output raw JSON ({ results })')
    .addHelpText('after', `
Chat models get a short ping, embedding models an embeddings call, decision models one yes/no question.
Audio, realtime, image and responses-only models have no test the gateway can run: they are reported as "not testable"
with their kind, which is not a failure. Calls are billed by the provider. Exit code 1 when a probe fails.
A test that proves a model unusable (the provider answers 404 naming the model, or says it is no chat model / needs audio)
disables it and marks it unavailable, for users with model:write; a later successful test on its id restores it.
If every tested model of a connection answers 404 nothing is disabled: the connection's endpoint is probably wrong.

Examples:
  routerly model test typesafe/jev-latest
  routerly model test openai/gpt-4o openai/gpt-4o-mini --json
  routerly model test --connection openai
`)
    .action(async (ids: string[], opts: { connection?: string; json?: boolean }) => {
      try {
        let target = [...ids];
        if (opts.connection) {
          const conn = await resolveConnection(opts.connection);
          const instances = await api<ModelInstance[]>('GET', '/api/instances');
          target.push(...instances.filter(i => i.connectionId === conn.id && !i.unavailable).map(i => i.id));
          target = [...new Set(target)];
        }
        if (target.length === 0) throw new Error(opts.connection ? 'No model of this connection can be tested.' : 'Give model ids or --connection');
        const results: (ModelTestResult & { id: string })[] = [];
        const marked: string[] = [], endpointSuspect: string[] = [];
        for (let i = 0; i < target.length; i += 200) {
          const res = await api<{ results: (ModelTestResult & { id: string })[]; marked?: string[]; endpointSuspect?: string[] }>('POST', '/api/models/test', { ids: target.slice(i, i + 200) });
          results.push(...res.results); marked.push(...(res.marked ?? [])); endpointSuspect.push(...(res.endpointSuspect ?? []));
        }
        if (opts.json) console.log(JSON.stringify({ results, marked, endpointSuspect }, null, 2));
        else for (const r of results) console.log((r.ok ? chalk.green : r.code === 'not_testable' ? chalk.gray : chalk.red)(describeTest(r.id, r)));
        if (!opts.json && results.length > 1) {
          const ok = results.filter(r => r.ok).length;
          const skipped = results.filter(r => r.code === 'not_testable').length;
          console.log(chalk.gray(`\n${ok} ok, ${results.length - ok - skipped} failed, ${skipped} not testable.`));
        }
        if (!opts.json) {
          if (marked.length) console.log(chalk.yellow(`Disabled by the test (unavailable): ${marked.join(', ')}`));
          for (const c of endpointSuspect) console.log(chalk.yellow(`Every model of "${c}" answers 404: check the connection's endpoint. Nothing was disabled.`));
        }
        if (results.some(r => !r.ok && r.code !== 'not_testable')) process.exitCode = 1;
      } catch (err) {
        if (err instanceof ApiError) console.error(chalk.red(`API error ${err.status}: ${err.message}`));
        else console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  // ── model add ──
  cmd.command('add')
    .description('Register a new LLM model (custom endpoint: give the upstream model id yourself)')
    .addHelpText('after', `
Examples:
  # OpenAI with automatic pricing preset
  routerly model add --id gpt-4o --provider openai --api-key sk-...

  # Anthropic
  routerly model add --id claude-3-5-sonnet-20241022 --provider anthropic --api-key sk-ant-...

  # Ollama local model (no API key, no cost)
  routerly model add --id llama3 --provider ollama --input-price 0 --output-price 0

  # OmniRoute alias (the id is typed by hand: nothing is read from the provider)
  routerly model add --id omniroute/auto/best-coding --provider omniroute --connection omniroute --price-untracked

  # Decision model (TypeSafe AI): not a chat model, cannot serve chat requests
  routerly model add --id jev-latest --provider typesafe --api-key <key>

  # Embedding model on an OpenAI-compatible endpoint (an id like text-embedding-* is embedding even without --kind)
  routerly model add --id my-vectors --provider custom --endpoint https://inference.example.com/v1 --kind embedding

  # Custom endpoint with monthly budget cap
  routerly model add --id my-model --provider custom \\
    --endpoint https://inference.example.com/v1 \\
    --input-price 1.0 --output-price 3.0 --monthly-budget 50

  # With full limits JSON (monthly cost cap + per-minute call rate)
  routerly model add --id gpt-4o --provider openai --api-key sk-... \\
    --limits-json '[{"metric":"cost","windowType":"period","period":"monthly","value":100},{"metric":"calls","windowType":"rolling","rollingAmount":1,"rollingUnit":"minute","value":60}]'

  # Interactive wizard for limits and pricing tiers
  routerly model add --id gpt-4o --provider openai --api-key sk-... --interactive

  # Bind to a preconfigured connection instead of inline credentials
  routerly model add --id gpt-4o --provider openai --connection conn-abc123
`)
    .requiredOption('--id <id>', 'Unique model ID (e.g. gpt-4o)')
    .requiredOption('--provider <provider>', `Provider: ${PROVIDERS.join(' | ')}`)
    .option('--connection <id|label>', 'Bind to an existing provider connection by id or label (see `routerly connections list`); omits inline credentials')
    .option('--endpoint <url>', 'Custom API endpoint (uses provider default if omitted)')
    .option('--api-key <key>', 'API key (stored plaintext; file permissions protect it). OAuth token: paste it whole, no spaces or line breaks inside')
    .option('--price-untracked', 'No tracked price (virtual aliases such as OmniRoute auto/*): calls are not priced, not the same as free (0). Excludes the price options')
    .option('--input-price <usd>', 'Cost per 1M input tokens in USD')
    .option('--output-price <usd>', 'Cost per 1M output tokens in USD')
    .option('--cache-price <usd>', 'Cache read cost per 1M tokens in USD')
    .option('--cache-write-price <usd>', 'Cache write cost per 1M tokens in USD (falls back to the input price when unset)')
    .option('--daily-budget <usd>', 'Global daily spend limit in USD (shorthand for --limits-json)')
    .option('--monthly-budget <usd>', 'Global monthly spend limit in USD (shorthand for --limits-json)')
    .option('--limits-json <json>', 'Limits array as JSON string')
    .option('--pricing-tiers-json <json>', 'Pricing tiers array as JSON string')
    .option('--interactive', 'Open interactive wizard for limits and pricing tiers')
    // Azure OpenAI
    .option('--azure-resource <name>', 'Azure resource name (azure-openai provider)')
    .option('--azure-deployment <id>', 'Azure deployment ID (azure-openai provider)')
    .option('--azure-api-version <v>', "Azure API version (azure-openai provider, default '2024-02-01')")
    // AWS Bedrock
    .option('--aws-region <region>', 'AWS region (bedrock provider)')
    .option('--aws-key-id <id>', 'AWS access key ID (bedrock provider)')
    .option('--aws-secret <secret>', 'AWS secret access key (bedrock provider)')
    // Google Vertex AI
    .option('--vertex-project <id>', 'Google Cloud project ID (vertex provider)')
    .option('--vertex-location <loc>', 'Vertex AI location, e.g. us-central1 (vertex provider)')
    .option('--vertex-sa-key <path>', 'Path to service account JSON key file (vertex provider)')
    // ChatGPT browser session
    .option('--cf-clearance <value>', 'cf_clearance cookie for Cloudflare bypass (openai-web provider)')
    .option('--capabilities <list>', 'Declared capabilities, e.g. tools,vision=false,streaming (keys: tools, thinking, vision, json, embedding, streaming, audio, reasoningEffort, verbosity, decision; key=false excludes the model from requests needing it)')
    .addOption(kindOption('What the model is for: chat, embedding (serves embedding requests, never chat) or decision (answers routing questions). Omitted: from the catalog and the id; the catalog sync keeps a kind you set'))
    .option('--timeout <ms>', 'Upstream request timeout in ms (default 60000)')
    .option('--privacy <json|@file>', 'Privacy claims you declare for this model (retention, training, region; each with source, verifiedAt, optional expiresAt - default 365 days - and reference): inline JSON or @path. Overrides the connection per property; routers with privacy requirements use it')
    .action(async (opts: {
      id: string; provider: string; connection?: string; endpoint?: string; apiKey?: string;
      priceUntracked?: boolean; inputPrice?: string; outputPrice?: string; cachePrice?: string; cacheWritePrice?: string; dailyBudget?: string; monthlyBudget?: string;
      limitsJson?: string; pricingTiersJson?: string; interactive?: boolean;
      azureResource?: string; azureDeployment?: string; azureApiVersion?: string;
      awsRegion?: string; awsKeyId?: string; awsSecret?: string;
      vertexProject?: string; vertexLocation?: string; vertexSaKey?: string;
      cfClearance?: string; timeout?: string; capabilities?: string; privacy?: string; kind?: string;
    }) => {
      rejectPriceConflict(opts);
      const timeout = parseTimeoutOpt(opts.timeout);
      const privacy = parsePrivacyOpts(opts);
      const capabilities = opts.capabilities !== undefined ? parseCapabilitiesOpt(opts.capabilities) : undefined;
      const preset = opts.priceUntracked ? undefined : PRICING_PRESETS[opts.id];
      // No flag and no preset: leave the price unset (list/show print `-`), never a silent 0.
      const inputPerMillion = opts.inputPrice ? parseFloat(opts.inputPrice) : preset?.inputPerMillion;
      const outputPerMillion = opts.outputPrice ? parseFloat(opts.outputPrice) : preset?.outputPerMillion;
      const cost: Partial<TokenCost> = {
        ...(inputPerMillion !== undefined ? { inputPerMillion } : {}),
        ...(outputPerMillion !== undefined ? { outputPerMillion } : {}),
        ...(opts.cachePrice ? { cachePerMillion: parseFloat(opts.cachePrice) } : {}),
        ...(opts.cacheWritePrice ? { cacheWritePerMillion: parseFloat(opts.cacheWritePrice) } : {}),
      };

      const providerEndpoints: Record<string, string> = {
        openai: 'https://api.openai.com/v1',
        anthropic: 'https://api.anthropic.com',
        'anthropic-oauth': 'https://api.anthropic.com',
        gemini: 'https://generativelanguage.googleapis.com/v1beta/openai/',
        ollama: 'http://localhost:11434/v1',
        typesafe: providersConf.typesafe.endpoint,
        omniroute: providersConf.omniroute.endpoint,
        'ollama-cloud': providersConf['ollama-cloud'].endpoint,
        minimax: providersConf.minimax.endpoint,
        'azure-openai': '',
        bedrock: '',
        vertex: '',
      };

      let limits: Limit[] | undefined;
      let pricingTiers: PricingTier[] | undefined;

      if (opts.interactive) {
        limits = await promptLimits();
        pricingTiers = await promptPricingTiers();
      } else {
        if (opts.limitsJson) {
          try { limits = JSON.parse(opts.limitsJson) as Limit[]; }
          catch { console.error(chalk.red('--limits-json: invalid JSON')); process.exit(1); }
        } else if (opts.dailyBudget || opts.monthlyBudget) {
          limits = [
            ...(opts.dailyBudget   ? [{ metric: 'cost' as const, windowType: 'period' as const, period: 'daily'   as const, value: parseFloat(opts.dailyBudget)   }] : []),
            ...(opts.monthlyBudget ? [{ metric: 'cost' as const, windowType: 'period' as const, period: 'monthly' as const, value: parseFloat(opts.monthlyBudget) }] : []),
          ];
        }
        if (opts.pricingTiersJson) {
          try { pricingTiers = JSON.parse(opts.pricingTiersJson) as PricingTier[]; }
          catch { console.error(chalk.red('--pricing-tiers-json: invalid JSON')); process.exit(1); }
        }
      }

      if (pricingTiers?.length) cost.pricingTiers = pricingTiers;

      // Read Vertex service account key file if provided (irrelevant when binding to a
      // preconfigured connection — that connection already carries its own credentials).
      let vertexServiceAccountKey: string | undefined;
      if (opts.vertexSaKey && !opts.connection) {
        const { readFile } = await import('node:fs/promises');
        try {
          vertexServiceAccountKey = await readFile(opts.vertexSaKey, 'utf-8');
        } catch {
          console.error(chalk.red(`Cannot read service account key file: ${opts.vertexSaKey}`));
          process.exit(1);
        }
      }

      // Accept a connection id or label. Lookup is best-effort: without connections:read
      // (or on an unexpected reply) the value is sent as-is, like before.
      let connectionId = opts.connection;
      if (connectionId) {
        let conns: { id: string; label?: string }[] | undefined;
        try { conns = await api<{ id: string; label?: string }[]>('GET', '/api/connections'); }
        catch { /* no connections:read — send the value unchanged */ }
        if (Array.isArray(conns)) {
          const match = conns.find(c => c.id === connectionId) ?? conns.find(c => c.label === connectionId);
          if (!match) {
            console.error(chalk.red(`Error: ${connectionNotFound(connectionId)}`));
            process.exit(1);
          }
          connectionId = match.id;
        }
      }

      const body = {
        id: opts.id,
        name: opts.id,
        provider: opts.provider,
        // The API reads flat price fields; `cost: null` = price not tracked.
        ...(opts.priceUntracked ? { cost: null } : cost),
        ...(timeout ? { timeout } : {}),
        ...(privacy !== undefined ? { privacy } : {}),
        ...(capabilities && Object.keys(capabilities).length ? { capabilities } : {}),
        ...(opts.kind ? { kind: opts.kind } : {}),
        ...(limits?.length ? { limits } : {}),
        ...(opts.connection
          ? { connectionId }
          : {
            endpoint: opts.endpoint ?? providerEndpoints[opts.provider] ?? '',
            apiKey: opts.apiKey,
            // Azure OpenAI
            ...(opts.azureResource    ? { azureResourceName: opts.azureResource }                     : {}),
            ...(opts.azureDeployment  ? { azureDeploymentId: opts.azureDeployment }                   : {}),
            ...(opts.azureApiVersion  ? { azureApiVersion: opts.azureApiVersion }                     : {}),
            // AWS Bedrock
            ...(opts.awsRegion        ? { awsRegion: opts.awsRegion }                                 : {}),
            ...(opts.awsKeyId         ? { awsAccessKeyId: opts.awsKeyId }                             : {}),
            ...(opts.awsSecret        ? { awsSecretAccessKey: opts.awsSecret }                        : {}),
            // Google Vertex AI
            ...(opts.vertexProject    ? { vertexProjectId: opts.vertexProject }                       : {}),
            ...(opts.vertexLocation   ? { vertexLocation: opts.vertexLocation }                       : {}),
            ...(vertexServiceAccountKey ? { vertexServiceAccountKey }                                 : {}),
            // ChatGPT browser session
            ...(opts.cfClearance      ? { cfClearance: opts.cfClearance }                             : {}),
          }),
      };

      try {
        const created = await api<ModelConfig & { kind?: string }>('POST', '/api/models', body);
        console.log(chalk.green(`✓ Model "${opts.id}" registered.`) + (created?.kind ? chalk.gray(` Kind: ${created.kind}.`) : '') + (preset ? chalk.gray(' (pricing from preset)') : ''));
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          console.error(chalk.red(`Model "${opts.id}" already exists. Use \`model remove\` first or \`model edit\`.`));
        } else {
          console.error(chalk.red(`Error: ${(err as Error).message}`));
        }
        process.exit(1);
      }
    });

  // ── model remove ──
  cmd.command('remove <ids...>')
    .description('Remove registered models (all or none)')
    .option('--cascade', 'Also remove the models from the routers, profiles and experiments that use them')
    .addHelpText('after', `
A model in use is not removed: the command lists where it is used.
With --cascade it is removed from there first, then deleted, in one operation.

Examples:
  routerly model remove gpt-4o
  routerly model remove openai/gpt-4o openai/gpt-4o-mini
  routerly model remove openai/gpt-5-mini --cascade
`)
    .action(async (ids: string[], opts: { cascade?: boolean }) => {
      const cascade = opts.cascade === true;
      try {
        let detached: ModelUsage[] = [];
        if (ids.length === 1) {
          await api<void>('DELETE', `/api/models/${encodeURIComponent(ids[0]!)}${cascade ? '?cascade=true' : ''}`);
        } else {
          detached = (await api<{ detached: ModelUsage[] }>('POST', '/api/models/delete', { ids, cascade })).detached ?? [];
        }
        for (const u of detached) console.log(chalk.dim(`  removed ${u.modelId} from ${u.type} "${u.name}"`));
        console.log(chalk.green(`✓ ${ids.length === 1 ? `Model "${ids[0]}"` : `${ids.length} models`} removed.`));
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          console.error(chalk.red(ids.length === 1 ? `Model "${ids[0]}" not found.` : 'One or more models not found: nothing removed.'));
        } else if (err instanceof ApiError && err.status === 409 && !cascade) {
          const usages = await api<{ usages: ModelUsage[] }>('POST', '/api/models/usages', { ids }).then(r => r.usages ?? [], () => []);
          console.error(chalk.red('Not removed: in use.'));
          for (const u of usages) console.error(`  ${u.modelId}  ${u.type} "${u.name}" (${u.id})`);
          if (!usages.length) console.error(`  ${err.message}`);
          console.error(chalk.yellow('Run again with --cascade to remove them from there and delete them.'));
        } else {
          console.error(chalk.red(`Error: ${(err as Error).message}`));
        }
        process.exit(1);
      }
    });

  // ── model edit ──
  cmd.command('edit <id>')
    .description('Edit a registered model')
    .addHelpText('after', `
Examples:
  # Update only the API key
  routerly model edit gpt-4o --api-key sk-new-key...

  # Change pricing
  routerly model edit gpt-4o --input-price 2.50 --output-price 10.00

  # Add a monthly cost limit
  routerly model edit gpt-4o \\
    --limits-json '[{"metric":"cost","windowType":"period","period":"monthly","value":200}]'

  # Stop at 90% of the provider's weekly window (providerMaxPercent needs providerWindow)
  routerly model edit claude-sonnet \\
    --limits-json '[{"metric":"calls","windowType":"period","period":"weekly","value":100,"providerWindow":"unified-7d","providerMaxPercent":90}]'

  # Declare capabilities (bare key = true, key=false excludes the model; '' clears)
  routerly model edit gpt-4o --capabilities tools,vision,streaming=false

  # Change what the model is for (chat, embedding, decision); the catalog sync keeps it
  routerly model edit text-embedding-3-small --kind chat

  # Rename a model
  routerly model edit old-id --new-id new-id

  # Edit limits and pricing tiers interactively
  routerly model edit gpt-4o --interactive

  # Override the connection's privacy claims, or go back to inheriting them
  routerly model edit gpt-4o --privacy @privacy.json
  routerly model edit gpt-4o --clear-privacy
`)
    .option('--new-id <id>', 'Change the model ID')
    .option('--provider <provider>', 'Change provider')
    .option('--endpoint <url>', 'Change API endpoint')
    .option('--api-key <key>', 'Update API key (OAuth token: no spaces or line breaks inside)')
    .option('--price-untracked', 'Remove the price: calls are not priced and not counted in cost limits (not the same as free, 0). Excludes the price options')
    .option('--input-price <usd>', 'Cost per 1M input tokens in USD')
    .option('--output-price <usd>', 'Cost per 1M output tokens in USD')
    .option('--cache-price <usd>', 'Cache read cost per 1M tokens in USD')
    .option('--cache-write-price <usd>', 'Cache write cost per 1M tokens in USD (empty string resets to the catalog value)')
    .option('--context-window <tokens>', 'Context window size in tokens')
    .option('--capabilities <list>', 'Declared capabilities, e.g. tools,vision=false,streaming (keys: tools, thinking, vision, json, embedding, streaming, audio, reasoningEffort, verbosity, decision; key=false excludes the model from requests needing it); empty string clears them)')
    .addOption(kindOption('What the model is for: chat, embedding or decision. A model in use is changed anyway; the routers, profiles and experiments using it are listed'))
    .option('--thinking <on|off>', 'Default reasoning on or off (refused when the model does not reason; pins the capabilities manually)')
    .option('--thinking-level <level>', `Default reasoning level (${THINKING_LEVELS.join('|')}; refused when the model does not offer it)`)
    .option('--timeout <ms>', 'Upstream request timeout in ms (default 60000; 0 resets to default)')
    .option('--limits-json <json>', 'Limits array as JSON string (replaces existing limits)')
    .option('--pricing-tiers-json <json>', 'Pricing tiers as JSON string (replaces existing tiers)')
    .option('--pricing-schedule-json <json>', 'Time-of-day price windows as a JSON array (replaces the existing windows; [] removes them; --reset pricingSchedule takes the catalog value)')
    .option('--interactive', 'Open interactive wizard for limits and pricing tiers')
    .option('--privacy <json|@file>', 'Replace the privacy metadata override (retention, training, region claims): inline JSON or @path')
    .option('--clear-privacy', 'Remove the privacy metadata override (the connection claims apply again)')
    .option('--reset <fields>', `Return fields to the catalog value (comma-separated: ${RESETTABLE_FIELDS.join(', ')})`)
    .action(async (id: string, opts: {
      reset?: string; newId?: string; provider?: string; endpoint?: string; apiKey?: string;
      priceUntracked?: boolean; inputPrice?: string; outputPrice?: string; cachePrice?: string; cacheWritePrice?: string; contextWindow?: string; timeout?: string;
      limitsJson?: string; pricingTiersJson?: string; pricingScheduleJson?: string; interactive?: boolean; capabilities?: string; thinking?: string; thinkingLevel?: string; privacy?: string; clearPrivacy?: boolean; kind?: string;
    }) => {
      rejectPriceConflict(opts);
      const timeout = parseTimeoutOpt(opts.timeout);
      const privacy = parsePrivacyOpts(opts);
      let capabilities = opts.capabilities !== undefined ? parseCapabilitiesOpt(opts.capabilities) : undefined;
      const resetFields = opts.reset ? opts.reset.split(',').map(f => f.trim()).filter(Boolean) : [];
      // --cache-price "" clears the override: back to the catalog value.
      if (opts.cachePrice === '' && !resetFields.includes('cachePerMillion')) resetFields.push('cachePerMillion');
      if (opts.cacheWritePrice === '' && !resetFields.includes('cacheWritePerMillion')) resetFields.push('cacheWritePerMillion');
      const badField = resetFields.find(f => !(RESETTABLE_FIELDS as readonly string[]).includes(f));
      if (badField) {
        console.error(chalk.red(`--reset: unknown field "${badField}" (allowed: ${RESETTABLE_FIELDS.join(', ')})`));
        process.exit(1);
      }
      // Fetch existing model
      let existing: ModelConfig;
      try {
        const models = await api<ModelConfig[]>('GET', '/api/models');
        const found = models.find((m) => m.id === id);
        if (!found) {
          console.error(chalk.red(`Model "${id}" not found.`));
          process.exit(1);
        }
        existing = found;
      } catch (err) {
        console.error(chalk.red(`Error fetching models: ${(err as Error).message}`));
        process.exit(1);
      }

      if (opts.thinking !== undefined || opts.thinkingLevel !== undefined) {
        capabilities = mergeThinking(opts, capabilities ?? existing.capabilities, (existing as WithReasoning).effective, id);
      }

      // Resolve limits
      let limits: Limit[] | undefined;
      if (opts.interactive) {
        limits = await promptLimits((existing as ModelConfig & { limits?: Limit[] }).limits ?? []);
      } else if (opts.limitsJson) {
        try { limits = JSON.parse(opts.limitsJson) as Limit[]; }
        catch { console.error(chalk.red('--limits-json: invalid JSON')); process.exit(1); }
      }

      // Resolve pricing tiers
      let pricingTiers: PricingTier[] | undefined;
      if (opts.interactive) {
        pricingTiers = await promptPricingTiers(existing.cost?.pricingTiers ?? []);
      } else if (opts.pricingTiersJson) {
        try { pricingTiers = JSON.parse(opts.pricingTiersJson) as PricingTier[]; }
        catch { console.error(chalk.red('--pricing-tiers-json: invalid JSON')); process.exit(1); }
      }

      // Resolve price windows: omitted keeps the stored ones (the service keeps them unless sent).
      let pricingSchedule: PriceWindow[] | undefined;
      if (opts.interactive) {
        pricingSchedule = await promptPriceWindows(existing.cost?.pricingSchedule ?? []);
      } else if (opts.pricingScheduleJson !== undefined) {
        try { pricingSchedule = JSON.parse(opts.pricingScheduleJson) as PriceWindow[]; }
        catch { console.error(chalk.red('--pricing-schedule-json: invalid JSON')); process.exit(1); }
        if (!Array.isArray(pricingSchedule)) { console.error(chalk.red('--pricing-schedule-json: must be a JSON array of price windows ([] removes them)')); process.exit(1); }
      }

      const inputPerMillion  = opts.inputPrice  ? parseFloat(opts.inputPrice)  : existing.cost?.inputPerMillion;
      const outputPerMillion = opts.outputPrice ? parseFloat(opts.outputPrice) : existing.cost?.outputPerMillion;
      const updatedCost: Partial<TokenCost> = {
        ...(inputPerMillion !== undefined ? { inputPerMillion } : {}),
        ...(outputPerMillion !== undefined ? { outputPerMillion } : {}),
        ...(opts.cachePrice ? { cachePerMillion: parseFloat(opts.cachePrice) } : {}),
        ...(opts.cacheWritePrice ? { cacheWritePerMillion: parseFloat(opts.cacheWritePrice) } : {}),
        ...(pricingTiers?.length ? { pricingTiers } : pricingTiers === undefined && existing.cost?.pricingTiers?.length ? { pricingTiers: existing.cost.pricingTiers } : {}),
      };

      const body: Record<string, unknown> = {
        provider:      opts.provider      ?? existing.provider,
        endpoint:      opts.endpoint      ?? existing.endpoint,
        // The API reads flat price fields; `cost: null` removes the price (not tracked).
        ...(opts.priceUntracked ? { cost: null } : updatedCost),
        ...(pricingSchedule !== undefined && !opts.priceUntracked ? { pricingSchedule } : {}),
        ...(opts.newId        ? { id: opts.newId }                                           : {}),
        ...(opts.apiKey       ? { apiKey: opts.apiKey }                                      : {}),
        ...(opts.contextWindow ? { contextWindow: parseInt(opts.contextWindow, 10) }          : {}),
        ...(timeout !== undefined ? { timeout: timeout === 0 ? null : timeout } : {}),
        ...(privacy !== undefined ? { privacy } : {}),
        // Omitted keeps the stored declarations; `{}` clears them.
        ...(capabilities ? { capabilities } : {}),
        ...(opts.kind ? { kind: opts.kind } : {}),
        // Un-pin the fields: the service takes the catalog value right away.
        ...(resetFields.length ? { fieldOverrides: { ...existing.fieldOverrides, ...Object.fromEntries(resetFields.map(f => [f, false])) } } : {}),
        // PUT clears limits when the body omits them: resend the existing ones.
        ...(limits !== undefined ? { limits }
          : (existing as ModelConfig & { limits?: Limit[] }).limits?.length ? { limits: (existing as ModelConfig & { limits?: Limit[] }).limits } : {}),
      };

      // The service skips a reset field that is present in the body: do not resend it.
      for (const f of resetFields) if (!(f === 'inputPerMillion' && opts.inputPrice) && !(f === 'outputPerMillion' && opts.outputPrice) && !(f === 'cachePerMillion' && opts.cachePrice) && !(f === 'cacheWritePerMillion' && opts.cacheWritePrice) && !(f === 'capabilities' && capabilities) && !(f === 'pricingSchedule' && pricingSchedule !== undefined)) delete body[f];

      try {
        const updated = await api<ModelConfig & { warnings?: { message: string }[] }>('PUT', `/api/models/${encodeURIComponent(id)}`, body);
        const newId = opts.newId ?? id;
        console.log(chalk.green(`✓ Model "${newId}" updated.`));
        if (opts.thinking !== undefined || opts.thinkingLevel !== undefined) console.log(chalk.gray('Reasoning default pinned manually (the catalog sync no longer changes the capabilities).'));
        for (const w of updated?.warnings ?? []) console.log(chalk.yellow(`Kind changed on a model in use. ${w.message}`));
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          console.error(chalk.red(`Model "${id}" not found.`));
        } else if (err instanceof ApiError && err.status === 409) {
          console.error(chalk.red(`A model with ID "${opts.newId}" already exists.`));
        } else {
          console.error(chalk.red(`Error: ${(err as Error).message}`));
        }
        process.exit(1);
      }
    });


  // ── model enable / disable ──
  for (const enabled of [true, false]) {
    const verb = enabled ? 'enable' : 'disable';
    cmd.command(`${verb} [ids...]`)
      .description(`${enabled ? 'Enable' : 'Disable'} models for routing (acting on a model clears its "new" mark)`)
      .option('--connection <idOrLabel>', 'Act on every model of this connection (with --new: only the new ones the provider offers)')
      .option('--new', 'Only models marked new (needs --connection)')
      .option('--json', 'Output the updated model ids as JSON')
      .addHelpText('after', `
Examples:
  routerly model ${verb} openai/gpt-4o openai/gpt-4o-mini
  routerly model ${verb} --connection openai --new
`)
      .action(async (ids: string[], opts: { connection?: string; new?: boolean; json?: boolean }) => {
        try {
          if (opts.new && !opts.connection) throw new Error('--new needs --connection');
          let target = [...ids];
          if (opts.connection) {
            const conn = await resolveConnection(opts.connection);
            const instances = await api<ModelInstance[]>('GET', '/api/instances');
            target.push(...instances
              .filter(i => i.connectionId === conn.id && (!opts.new || (i.isNew === true && !i.unavailable)))
              .map(i => i.id));
            target = [...new Set(target)];
          }
          if (target.length === 0) {
            if (!opts.connection) throw new Error('Give model ids or --connection');
            if (opts.json) console.log(JSON.stringify({ ids: [] }));
            else console.log(chalk.yellow('No matching models; nothing changed.'));
            return;
          }
          await api('POST', '/api/models/state', { ids: target, enabled });
          if (opts.json) console.log(JSON.stringify({ ids: target, enabled }, null, 2));
          else console.log(chalk.green(`✓ ${target.length} model${target.length === 1 ? '' : 's'} ${enabled ? 'enabled' : 'disabled'}.`));
        } catch (err) {
          if (err instanceof ApiError) console.error(chalk.red(`API error ${err.status}: ${err.message}`));
          else console.error(chalk.red(`Error: ${(err as Error).message}`));
          process.exit(1);
        }
      });
  }

  // ── model discover ──
  cmd.command('discover')
    .description('Browse the built-in model catalog with capabilities and pricing')
    .option('--provider <name>', 'Filter by provider (openai, anthropic, gemini, ollama)')
    .option('--json', 'Output raw JSON')
    .addHelpText('after', `
Examples:
  routerly model discover
  routerly model discover --provider anthropic
  routerly model discover --json
`)
    .action(async (opts: { provider?: string; json?: boolean }) => {
      interface CatalogEntry {
        id: string;
        provider: string;
        name: string;
        contextWindow: number;
        modalities?: string[];
        pricing: { inputPer1kTokens: number; outputPer1kTokens: number } | null;
        local?: boolean;
        billing?: 'subscription';
        isConfigured: boolean;
        kind?: string;
      }

      let entries: CatalogEntry[];
      try {
        entries = await api<CatalogEntry[]>('GET', '/api/models/catalog');
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          console.log(chalk.yellow('Model catalog not available on this server version.'));
          return;
        }
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }

      if (opts.provider) {
        entries = entries.filter(e => e.provider.toLowerCase() === opts.provider!.toLowerCase());
      }

      if (opts.json) {
        console.log(JSON.stringify(entries, null, 2));
        return;
      }

      if (entries.length === 0) {
        console.log(chalk.yellow('No models found for the given filter.'));
        return;
      }

      const table = new Table({
        head: ['Model', 'Provider', 'Type', 'Context', 'Modalities', 'Input /1K', 'Output /1K'].map(h => chalk.cyan(h)),
      });

      for (const e of entries) {
        const configured = e.isConfigured ? chalk.green(' ★') : '';
        // free/local: explicit local flag OR zero-priced (a $0/$0 model is free regardless of the flag).
        const unpriced = e.pricing === null;
        const isFree = e.local || (!unpriced && e.pricing!.inputPer1kTokens === 0 && e.pricing!.outputPer1kTokens === 0);
        const sub = e.billing === 'subscription';
        const priceIn  = sub ? priceCell(e, undefined) : unpriced ? chalk.gray('-- not published') : isFree ? chalk.green('free/local') : fmtUsd(e.pricing!.inputPer1kTokens);
        const priceOut = sub ? priceCell(e, undefined) : unpriced ? chalk.gray('-- not published') : isFree ? chalk.green('free/local') : fmtUsd(e.pricing!.outputPer1kTokens);
        const ctx = e.contextWindow >= 1_000_000
          ? `${(e.contextWindow / 1_000_000).toFixed(1)}M`
          : `${Math.round(e.contextWindow / 1000)}k`;

        table.push([
          e.id + configured,
          e.provider,
          kindOfModel(e),
          ctx,
          (e.modalities ?? []).join(', ') || '—',
          priceIn,
          priceOut,
        ]);
      }

      console.log(table.toString());
      console.log(chalk.gray(`\n${entries.length} model${entries.length !== 1 ? 's' : ''} shown. ★ = configured in Routerly.`));
    });

  return cmd;
}
