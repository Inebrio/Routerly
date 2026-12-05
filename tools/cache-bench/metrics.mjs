/** Counters of the cache bench: from Claude Code messages and Routerly usage records to one comparable shape. */

/** Price of each counter in input-token equivalents (cache write 1.25x, cache read 0.1x, output 5x). */
export const WEIGHTS = { input: 1, cacheWrite: 1.25, cacheRead: 0.1, output: 5 };

const round = (n, digits = 4) => Math.round(n * 10 ** digits) / 10 ** digits;

export const costEquivalent = (c) =>
  round(c.inputTokens * WEIGHTS.input + c.cacheWriteTokens * WEIGHTS.cacheWrite + c.cacheReadTokens * WEIGHTS.cacheRead + c.outputTokens * WEIGHTS.output, 2);

const FIELDS = ['contextTokens', 'inputTokens', 'cacheWriteTokens', 'cacheReadTokens', 'outputTokens'];

/** Totals, per-message averages and cost of a list of normalised messages. */
export function summarize(messages) {
  const totals = Object.fromEntries(FIELDS.map((f) => [f, messages.reduce((n, m) => n + m[f], 0)]));
  const perMessage = Object.fromEntries(FIELDS.map((f) => [f, messages.length ? round(totals[f] / messages.length, 1) : 0]));
  return { calls: messages.length, totals, perMessage, costEquivalent: costEquivalent(totals) };
}

/** A direct or routed session: its summary, and apart each model that answered, since their prices differ. */
export function summarizeSession(messages) {
  const models = [...new Set(messages.map((m) => m.model))];
  return { ...summarize(messages), byModel: Object.fromEntries(models.map((id) => [id, summarize(messages.filter((m) => m.model === id))])), messages };
}

/** Anthropic usage object (Claude Code session log) to a normalised message. `input_tokens` excludes the cache. */
export function fromClaudeUsage(usage) {
  const input = usage.input_tokens ?? 0;
  const write = usage.cache_creation_input_tokens ?? 0;
  const read = usage.cache_read_input_tokens ?? 0;
  return {
    contextTokens: input + write + read,
    inputTokens: input,
    cacheWriteTokens: write,
    cacheWrite5mTokens: usage.cache_creation?.ephemeral_5m_input_tokens ?? 0,
    cacheWrite1hTokens: usage.cache_creation?.ephemeral_1h_input_tokens ?? 0,
    cacheReadTokens: read,
    outputTokens: usage.output_tokens ?? 0,
  };
}

/** Routerly usage record to a normalised message. There `inputTokens` includes the cached and the written tokens. */
export function fromUsageRecord(record) {
  const context = record.inputTokens ?? 0;
  const read = record.cachedInputTokens ?? 0;
  const write = record.cacheCreationInputTokens ?? 0;
  return {
    contextTokens: context,
    inputTokens: Math.max(0, context - read - write),
    cacheWriteTokens: write,
    cacheReadTokens: read,
    outputTokens: record.outputTokens ?? 0,
  };
}

/**
 * What the settings of a rung actually did, as Routerly recorded it: a rung whose setting never applied
 * measures nothing, and its numbers must not be read as the cost of that setting.
 */
export function effectsOf(records) {
  const callConfig = new Map();
  const optimizers = {};
  const compactor = { calls: 0, outcomes: {}, tokensBefore: 0, tokensAfter: 0 };
  for (const r of records) {
    if (r.callConfig) {
      const { tier, applied, skipped = [] } = r.callConfig;
      const key = JSON.stringify({ tier, applied, skipped });
      callConfig.set(key, (callConfig.get(key) ?? 0) + 1);
    }
    for (const step of r.optimizers ?? []) {
      const total = (optimizers[step.id] ??= { calls: 0, rolledBack: 0, tokensBefore: 0, tokensAfter: 0 });
      total.calls += 1;
      total.rolledBack += step.rolledBack ? 1 : 0;
      total.tokensBefore += step.tokensBefore;
      total.tokensAfter += step.tokensAfter;
    }
    if (r.compactor) {
      compactor.calls += 1;
      compactor.outcomes[r.compactor.outcome] = (compactor.outcomes[r.compactor.outcome] ?? 0) + 1;
      compactor.tokensBefore += r.compactor.tokensBefore;
      compactor.tokensAfter += r.compactor.tokensAfter;
    }
  }
  return { callConfig: [...callConfig].map(([key, calls]) => ({ ...JSON.parse(key), calls })), optimizers, compactor };
}

const isCompletion = (r) => !r.callType || r.callType === 'completion';

/**
 * Usage records of one rung: the calls that answered the client, and apart the ones Routerly made on its
 * own (routing model, guardrail, summary), which Claude Code never sees.
 */
export function summarizeRecords(records, modelName = (id) => id) {
  const answered = records.filter(isCompletion);
  const own = records.filter((r) => !isCompletion(r));
  const ok = answered.filter((r) => r.outcome === 'success');
  const models = {};
  for (const r of ok) models[modelName(r.modelId)] = (models[modelName(r.modelId)] ?? 0) + 1;
  return {
    ...summarize(ok.map(fromUsageRecord)),
    errors: answered.length - ok.length,
    models,
    effects: effectsOf(answered),
    internal: summarize(own.map(fromUsageRecord)),
  };
}

const ratio = (value, reference) => (reference ? round(value / reference) : null);

/** A rung against its direct reference. Null where the reference counted nothing. */
export function compare(summary, reference) {
  return {
    calls: ratio(summary.calls, reference.calls),
    cacheWrite: ratio(summary.totals.cacheWriteTokens, reference.totals.cacheWriteTokens),
    cacheRead: ratio(summary.totals.cacheReadTokens, reference.totals.cacheReadTokens),
    costEquivalent: ratio(summary.costEquivalent, reference.costEquivalent),
  };
}
