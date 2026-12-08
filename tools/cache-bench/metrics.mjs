/** Counters of the cache bench: from Claude Code messages and Routerly usage records to one comparable shape. */

/** Price of each counter in input-token equivalents (cache write 1.25x, cache read 0.1x, output 5x). */
export const WEIGHTS = { input: 1, cacheWrite: 1.25, cacheRead: 0.1, output: 5 };

const round = (n, digits = 4) => Math.round(n * 10 ** digits) / 10 ** digits;

export const equivalentCost = (c) =>
  round(c.inputTokens * WEIGHTS.input + c.cacheWriteTokens * WEIGHTS.cacheWrite + c.cacheReadTokens * WEIGHTS.cacheRead + c.outputTokens * WEIGHTS.output, 2);

const FIELDS = ['contextTokens', 'inputTokens', 'cacheWriteTokens', 'cacheReadTokens', 'outputTokens'];

/** Anthropic usage object (Claude Code session log) to a message. `input_tokens` excludes the cache. */
export function fromClaudeUsage(usage) {
  const input = usage.input_tokens ?? 0;
  const write = usage.cache_creation_input_tokens ?? 0;
  const read = usage.cache_read_input_tokens ?? 0;
  const counters = {
    contextTokens: input + write + read,
    inputTokens: input,
    cacheWriteTokens: write,
    // Null, not zero, when the log does not split the writes by lifetime.
    cacheWrite5m: usage.cache_creation?.ephemeral_5m_input_tokens ?? null,
    cacheWrite1h: usage.cache_creation?.ephemeral_1h_input_tokens ?? null,
    cacheReadTokens: read,
    outputTokens: usage.output_tokens ?? 0,
  };
  return { ...counters, equivalentCost: equivalentCost(counters) };
}

/** Totals, per-message averages and cost of a list of messages. Averages are null with no message. */
export function summarize(messages) {
  const totals = Object.fromEntries(FIELDS.map((f) => [f, messages.reduce((n, m) => n + m[f], 0)]));
  const perMessage = messages.length ? Object.fromEntries(FIELDS.map((f) => [f, round(totals[f] / messages.length, 1)])) : null;
  return { calls: messages.length, totals, perMessage, equivalentCost: equivalentCost(totals) };
}

export function summarizeByModel(messages) {
  const models = [...new Set(messages.map((m) => m.model))];
  return Object.fromEntries(models.map((id) => [id, summarize(messages.filter((m) => m.model === id))]));
}

const isCompletion = (r) => !r.callType || r.callType === 'completion';

/**
 * Usage records of one repetition, apart from the client's counters (they are two sources, never merged).
 * `internalCalls` are those Routerly made on its own (routing model, guardrail, summary). A call whose
 * provider reported no tokens makes the token counters unknown (null), never zero.
 */
export function summarizeRecords(records, modelName = (id) => id) {
  const answered = records.filter(isCompletion);
  const ok = answered.filter((r) => r.outcome === 'success');
  const byModel = {};
  for (const r of ok) byModel[modelName(r.modelId)] = (byModel[modelName(r.modelId)] ?? 0) + 1;
  const unknownTokenCalls = ok.filter((r) => r.tokensUnknown).length;
  // In a usage record `inputTokens` includes the tokens read from and written to the cache.
  const sum = (of) => (unknownTokenCalls ? null : ok.reduce((n, r) => n + of(r), 0));
  return {
    calls: ok.length,
    errors: answered.length - ok.length,
    internalCalls: records.length - answered.length,
    byModel,
    inputUncached: sum((r) => Math.max(0, (r.inputTokens ?? 0) - (r.cachedInputTokens ?? 0) - (r.cacheCreationInputTokens ?? 0))),
    cacheWrite: sum((r) => r.cacheCreationInputTokens ?? 0),
    cacheRead: sum((r) => r.cachedInputTokens ?? 0),
    output: sum((r) => r.outputTokens ?? 0),
    unknownTokenCalls,
  };
}

/**
 * What the settings of a step actually did, as Routerly recorded it: a step whose setting never applied
 * measures nothing, and its numbers must not be read as the cost of that setting.
 */
export function effectsOf(records) {
  const callConfig = new Map();
  const optimizers = {};
  const compactor = { calls: 0, outcomes: {}, tokensBefore: 0, tokensAfter: 0 };
  for (const r of records.filter(isCompletion)) {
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

const ratio = (value, reference) => (reference ? round(value / reference) : null);

/** A step against its direct run, from the client's counters. Null where the direct run counted nothing. */
export function compare(step, reference) {
  return {
    cost: ratio(step.equivalentCost, reference.equivalentCost),
    cacheWrite: ratio(step.totals.cacheWriteTokens, reference.totals.cacheWriteTokens),
    cacheRead: ratio(step.totals.cacheReadTokens, reference.totals.cacheReadTokens),
  };
}

/** Which cache lifetimes the writes of these messages used. */
const lifetimes = (messages) => ['cacheWrite5m', 'cacheWrite1h'].filter((k) => messages.some((m) => m[k] > 0)).join('+');

/** What a reader must know before comparing the numbers of a step. */
export function warningsOf(step, plan, reference) {
  const warnings = [];
  const messages = step.reps.flatMap((r) => r.messages);
  const direct = reference?.reps.flatMap((r) => r.messages) ?? [];
  if (lifetimes(messages) && lifetimes(direct) && lifetimes(messages) !== lifetimes(direct)) {
    warnings.push({ code: 'ttlMismatch', message: `cache writes of this step use ${lifetimes(messages)}, those of the direct run ${lifetimes(direct)}: their prices and expiry differ` });
  }
  for (const rep of step.reps) {
    const usage = rep.routerlyUsage;
    if (!usage) continue;
    if (usage.unknownTokenCalls) warnings.push({ code: 'unknownTokens', message: `repetition ${rep.rep}: ${usage.unknownTokenCalls} calls with no token count in Routerly's usage` });
    if (usage.calls !== rep.calls) warnings.push({ code: 'usageDiffers', message: `repetition ${rep.rep}: the client counts ${rep.calls} calls, Routerly's usage ${usage.calls}` });
    else if (usage.cacheWrite !== null && (usage.cacheWrite !== rep.totals.cacheWriteTokens || usage.cacheRead !== rep.totals.cacheReadTokens)) {
      warnings.push({ code: 'usageDiffers', message: `repetition ${rep.rep}: cache counters of the client and of Routerly's usage differ` });
    }
  }
  if (step.effects && plan.optimizer && !step.effects.optimizers[plan.optimizer]) {
    warnings.push({ code: 'noEffect', message: `optimizer ${plan.optimizer} changed no request of this step` });
  }
  if (step.effects && plan.compactor && !step.effects.compactor.outcomes.compacted) {
    warnings.push({ code: 'noEffect', message: 'the compactor changed no request of this step' });
  }
  return warnings;
}
