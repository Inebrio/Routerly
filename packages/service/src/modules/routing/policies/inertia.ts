import type { PolicyFn, PolicyRoutingEntry } from './types.js';
import { INERTIA_DEFAULTS, inertiaConfigIssues, inertiaModeOf, inertiaStrength, modelHasPromptCache, type InertiaMode, type ModelConfig } from '@routerly/shared';
import { ratesFor } from '../../../lib/cost.js';
import { CACHE_TTL_ONE_HOUR_MS, conversationTurnOf, type ConversationTurn } from '../conversationCache.js';

/**
 * Policy: inertia (ROUT-1201)
 *
 * Between two tasks of the same conversation, favours the models that still hold its context in prompt cache,
 * in proportion to how long that context is, and stops opposing a change when the expected saving of the
 * other model beats the cost of rewriting the context. The state is the conversation cache (ROUT-1108), the
 * same one that flags the `cacheSwitch` of a call. Never excludes.
 *
 *   s = min(1, context / fullStrengthTokens)
 *   others:            0.5 − 0.5·s·d(c),  d(c) = clamp((R − S) / R, 0, 1)  (share of the rewrite the saving leaves unpaid)
 *   in cache:          0.5 + 0.5·s·k·d*,  k = min(1, own cached tokens / context), d* = min d(c) over the scored others (1 when none)
 *   R = context × cache-write price (input price when none)
 *   S = (steady cost of the cheapest cached model − steady cost of the candidate) × expectedCalls
 *   steady cost = context × cache-read price + estimated output × output price
 * Continuous: as S approaches R both sides approach 0.5; a switch that pays (d* = 0) cancels the advantage of staying, and the
 * other policies decide (ROUT-1053).
 *
 * Modes (ROUT-1214). `savings`: with a warm cache the candidates for which the switch does not pay (or whose price is unknown) are
 * demoted, never excluded. `always`: the routing engine holds the model that served the conversation (router.ts); this policy still
 * scores, so the trace has its detail per candidate. No mode: scores only, as before; an absent mode is never read as `savings`. Kept for saved
 * policies only (ROUT-1265: never migrated to `savings`, listed at startup by inertia-mode-report.ts).
 *
 * No valid cache: abstains (every point 0.5, `detail.reason` `no_cache`). A model without prompt cache never gets the advantage. A price
 * that is needed and unknown: `unscored` with `price_unknown`. Config contract: inertiaConfigIssues in shared.
 */
const NEUTRAL = 0.5;
const MILLION = 1_000_000;

export interface InertiaSettings { ttlMinutes: number; fullStrengthTokens: number; expectedCalls: number; mode?: InertiaMode; invalid: boolean }

/** Effective settings: each absent or invalid field takes its default. */
export function inertiaSettings(config: unknown): InertiaSettings {
  const bad = new Set(inertiaConfigIssues(config).map(i => i.path));
  const c = (config && typeof config === 'object' && !Array.isArray(config) ? config : {}) as Record<string, unknown>;
  const pick = (k: keyof typeof INERTIA_DEFAULTS): number => (c[k] !== undefined && !bad.has(k) ? (c[k] as number) : INERTIA_DEFAULTS[k]);
  return { ttlMinutes: pick('ttlMinutes'), fullStrengthTokens: pick('fullStrengthTokens'), expectedCalls: pick('expectedCalls'), ...(inertiaModeOf(c) ? { mode: inertiaModeOf(c)! } : {}), invalid: bad.size > 0 };
}

const round = (n: number, d = 4) => +n.toFixed(d);

/** Output the call is expected to produce: the request's cap up to 4096, 1024 when it sets none. */
function estimatedOutput(request: { max_tokens?: number; max_completion_tokens?: number }): number {
  const cap = request.max_tokens ?? request.max_completion_tokens;
  return typeof cap === 'number' && cap > 0 ? Math.min(cap, 4096) : 1024;
}

/** Cost of the context at the model's prices, or null when the model has no price. */
function pricesOf(model: ModelConfig, context: number, at = new Date()) {
  if (!model.cost) return null;
  const r = ratesFor(model.cost, context, at);
  const cached = modelHasPromptCache(model);
  return {
    write: (cached ? (model.cost.cacheWritePerMillion ?? r.inputPerMillion) : r.inputPerMillion) / MILLION,
    read: (cached ? (r.cachePerMillion ?? r.inputPerMillion) : r.inputPerMillion) / MILLION,
    output: r.outputPerMillion / MILLION,
  };
}

/** Cost of rewriting `context` tokens on `model` (cache-write price), or null when the model has no price. Shared with the llm policy's prompt block. */
export function rewriteCostOf(model: ModelConfig, context: number): number | null {
  const p = pricesOf(model, context);
  return p ? context * p.write : null;
}

/** Cache entries still valid for this policy's settings (prompt cache and within the duration), and the context they hold. */
export function validCacheEntries(models: ModelConfig[], turn: ConversationTurn | undefined, settings: InertiaSettings, now = Date.now()) {
  const ttlMs = turn?.ttlMs === CACHE_TTL_ONE_HOUR_MS || turn?.stateTtlMs === CACHE_TTL_ONE_HOUR_MS ? CACHE_TTL_ONE_HOUR_MS : settings.ttlMinutes * 60_000;
  const byId = new Map(models.map(m => [m.id, m]));
  // A model counts only if it has a prompt cache and its entry is within the duration.
  const valid = (turn?.cached ?? []).filter(c => now - c.ts < ttlMs && byId.has(c.model) && modelHasPromptCache(byId.get(c.model)!));
  const context = Math.max(0, ...valid.map(c => c.contextTokens));
  return { valid, context, ttlMs, byId };
}

export interface InertiaInput {
  models: ModelConfig[];
  turn: ConversationTurn | undefined;
  request: { max_tokens?: number; max_completion_tokens?: number };
  settings: InertiaSettings;
  now?: number;
}

export function inertiaScores(input: InertiaInput): { routing: PolicyRoutingEntry[]; unscored: { model: string; reason: string }[]; demotes?: string[] } {
  const { models, turn, settings, now = Date.now() } = input;
  const { valid, context, ttlMs, byId } = validCacheEntries(models, turn, settings, now);
  if (valid.length === 0 || context === 0) return { routing: models.map(m => ({ model: m.id, point: NEUTRAL, detail: { reason: 'no_cache' } })), unscored: [] };

  const out = estimatedOutput(input.request);
  const steady = (m: ModelConfig): number | null => {
    const p = pricesOf(m, context, new Date(now));
    return p ? context * p.read + out * p.output : null;
  };
  // Staying put costs what the cheapest cached model costs per call.
  const stay = valid.map(c => ({ c, cost: steady(byId.get(c.model)!) })).filter(x => x.cost !== null).sort((a, b) => a.cost! - b.cost!)[0];
  const reference = stay?.c ?? [...valid].sort((a, b) => b.contextTokens - a.contextTokens)[0]!;
  const common = (c: { model: string; ts: number }) => ({ cachedModel: c.model, cacheAgeSeconds: Math.round((now - c.ts) / 1000), ttlSeconds: Math.round(ttlMs / 1000), contextTokens: context });

  const s = inertiaStrength(context, settings.fullStrengthTokens);
  const routing: PolicyRoutingEntry[] = [];
  const unscored: { model: string; reason: string }[] = [];
  const demotes: string[] = [];
  const held: { m: ModelConfig; own: (typeof valid)[number] }[] = [];
  let bestUnpaid = 1;
  for (const m of models) {
    const own = valid.find(c => c.model === m.id);
    if (own) { held.push({ m, own }); routing.push({ model: m.id, point: NEUTRAL }); continue; }
    const p = pricesOf(m, context, new Date(now));
    const candidateSteady = steady(m);
    if (!p || candidateSteady === null || stay === undefined) { unscored.push({ model: m.id, reason: 'price_unknown' }); demotes.push(m.id); continue; }
    const rewriteCost = rewriteCostOf(m, context) ?? 0;
    const expectedSaving = (stay.cost! - candidateSteady) * settings.expectedCalls;
    const worthwhile = expectedSaving > rewriteCost;
    // A free rewrite is repaid by any positive saving.
    const unpaid = rewriteCost > 0 ? Math.min(1, Math.max(0, (rewriteCost - expectedSaving) / rewriteCost)) : (expectedSaving > 0 ? 0 : 1);
    bestUnpaid = Math.min(bestUnpaid, unpaid);
    if (!worthwhile) demotes.push(m.id);
    routing.push({
      model: m.id, point: round(NEUTRAL - NEUTRAL * s * unpaid),
      detail: { ...common(reference), strength: round(s), unpaidRewrite: round(unpaid), rewriteCost: round(rewriteCost, 6), expectedSaving: round(expectedSaving, 6), switchWorthwhile: worthwhile },
    });
  }
  // A cached model's point needs the best switch on offer, known only now.
  for (const { m, own } of held) {
    const sk = s * Math.min(1, own.contextTokens / context);
    Object.assign(routing.find(e => e.model === m.id)!, { point: round(NEUTRAL + NEUTRAL * sk * bestUnpaid), detail: { ...common(own), strength: round(sk), unpaidRewrite: round(bestUnpaid) } });
  }
  return { routing, unscored, ...(settings.mode === 'savings' && demotes.length > 0 ? { demotes } : {}) };
}

/**
 * The policy is on for this router: the conversation's cache state is kept on disk. The duration is the policy's, so the state is read
 * back with it. Also called by the router in `always` mode for a turn that never reaches the policy (a single candidate).
 */
export function markTurnForInertia(turn: ConversationTurn, settings: InertiaSettings): void {
  turn.persist = true;
  if (turn.ttlMs !== CACHE_TTL_ONE_HOUR_MS) turn.ttlMs = settings.ttlMinutes * 60_000;
}

export const inertiaPolicy: PolicyFn = async ({ request, candidates, config, log, routerId, token, conversationId, at }) => {
  const settings = inertiaSettings(config);
  if (settings.invalid) log?.warn({ config }, 'inertia: saved config is not valid, defaults used for the invalid fields');
  const turn = routerId ? conversationTurnOf(request, routerId, token?.id, conversationId) : undefined;
  if (turn) markTurnForInertia(turn, settings);
  const { routing, unscored, demotes } = inertiaScores({ models: candidates.map(c => c.model), turn, request, settings, ...(at ? { now: at.getTime() } : {}) });
  return { routing, ...(unscored.length > 0 ? { unscored } : {}), ...(demotes ? { demotes } : {}) };
};
