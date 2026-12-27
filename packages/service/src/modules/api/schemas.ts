import { z } from 'zod';
import { LLM_ROUTING_TIMEOUT_MIN_MS, LLM_ROUTING_TIMEOUT_MAX_MS } from '../routing/llm-routing-models.js';
import { COMPACTOR_POLICY_IDS, REWRITE_BACKENDS, REWRITE_INTENSITIES, type RoutingPolicy, LLMLINGUA_CHECKPOINTS, OPTIMIZER_CATALOG, type OptimizerId, policyConfigIssues, inertiaPolicyIssues, USAGE_GROUP_BY, AUXILIARY_SERVE_WITH, validatePricingSchedule, type TokenCost } from '@routerly/shared';

/**
 * Zod schemas for the router config shapes that more than one route file has
 * to validate: guardrails, PII and optimizers. They live here rather than in
 * api.ts because profiles.ts validates the same shapes, and api.ts imports
 * profiles.ts, so importing back the other way would be a cycle.
 */

const guardrailScope = z.enum(['user', 'new', 'conversation']);

const ruleCommonFields = {
  enabled: z.boolean().optional(),
  // Judge/scan scope. Required for regex/semantic; optional for topic/moderation
  // (omitted = inject-only, no judge). Enforced in .superRefine below.
  target: z.enum(['request', 'response', 'both']).optional(),
  block: z.boolean().optional(),
  log: z.boolean().optional(),
  blockMessage: z.string().optional(),
  useJudgeResponse: z.boolean().optional(),
  // (topic/moderation only) Inject the rule instruction into the request system
  // prompt. Independent of the judge; see cross-field checks in .superRefine.
  inject: z.boolean().optional(),
  // Request judge cadence in a tool-call loop (ROUT-1416); absent = 'every'.
  requestRounds: z.enum(['every', 'first']).optional(),
  // Which text of the request the rule checks; absent = 'new'.
  requestScope: guardrailScope.optional(),
};

export const guardrailRuleSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('regex'), ...ruleCommonFields, config: z.object({ patterns: z.array(z.string()) }) }),
  z.object({ type: z.literal('semantic'), ...ruleCommonFields, config: z.object({ embeddingModelId: z.string(), examples: z.array(z.string()), threshold: z.number().min(0).max(1).optional(), fallbackModelIds: z.array(z.string()).optional() }) }),
  z.object({ type: z.literal('topic'), ...ruleCommonFields, config: z.object({ modelId: z.string().optional(), allowedTopics: z.string(), threshold: z.number().min(0).max(1).optional(), fallbackModelIds: z.array(z.string()).optional() }) }),
  z.object({ type: z.literal('moderation'), ...ruleCommonFields, config: z.object({ modelId: z.string().optional(), threshold: z.number().min(0).max(1).optional(), systemPrompt: z.string().optional(), fallbackModelIds: z.array(z.string()).optional() }) }),
]).superRefine((rule, ctx) => {
  const inject = (rule as { inject?: boolean }).inject === true;
  const canInject = rule.type === 'topic' || rule.type === 'moderation';
  // inject is a topic/moderation-only flag.
  if (inject && !canInject) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'inject is only valid for topic or moderation rules', path: ['inject'] });
  }
  // regex/semantic always scan a side; topic/moderation may skip the judge when injecting.
  if (!rule.target) {
    if (!canInject) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'target is required', path: ['target'] });
    } else if (!inject) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'a topic/moderation rule must judge (set target) or inject', path: ['target'] });
    }
  }
  // Judge model is required whenever the judge runs (target set).
  if (canInject && rule.target && !(rule.config as { modelId?: string }).modelId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'config.modelId is required when a target is set', path: ['config', 'modelId'] });
  }
});

export const guardrailConfigSchema = z.object({
  detectInjection: z.boolean().optional(),
  injectionScope: guardrailScope.optional(),
  rules: z.array(guardrailRuleSchema),
});

export const piiEntityEnum = z.enum(['EMAIL', 'PHONE', 'CREDIT_CARD', 'SSN', 'IBAN']);

export const piiPolicySchema = z.object({
  enabled: z.boolean().optional(),
  entities: z.array(piiEntityEnum).optional(),
  customPatterns: z.array(z.string()).optional(),
  target: z.enum(['request', 'response', 'both']),
  mode: z.enum(['redact', 'reversible']).optional(),
  outputBufferSize: z.number().int().min(10).max(500).optional(),
}).refine((p) => p.mode !== 'reversible' || p.target !== 'response', {
  path: ['mode'],
  message: 'A reversible policy masks the request: target must be request or both',
});

export const piiConfigSchema = z.object({
  policies: z.array(piiPolicySchema),
});

// Derived from the catalog, never hand-listed: a hand-listed copy is what made
// `json-table` unsaveable the day it shipped, with every save and every preview
// answering 400 "Invalid optimizers config".
export const optimizerIdEnum = z.enum(
  Object.keys(OPTIMIZER_CATALOG) as [OptimizerId, ...OptimizerId[]],
);

// threshold's natural range depends on the optimizer: ccr (turn count) and
// headroom (token budget) are unbounded positive numbers; relevance and
// llmlingua-2 use a 0-1 ratio.
const RATIO_THRESHOLD_IDS = new Set(['relevance', 'llmlingua-2']);

export const optimizerStepSchema = z.object({
  id: optimizerIdEnum,
  enabled: z.boolean(),
  threshold: z.number().nonnegative().optional(),
  // Only llmlingua-2 runs on a checkpoint, and only one of the curated keys:
  // a free-text repo id would be fetched in full before anything could tell
  // whether it is even the right kind of model.
  model: z.enum(LLMLINGUA_CHECKPOINTS.map(c => c.key) as [string, ...string[]]).optional(),
}).superRefine((step, ctx) => {
  if (step.threshold !== undefined && RATIO_THRESHOLD_IDS.has(step.id) && step.threshold > 1) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${step.id}: threshold must be between 0 and 1`, path: ['threshold'] });
  }
  // The lower bound is the catalog's, so a step the dashboard offers (relevance 0) is never refused here.
  const min = OPTIMIZER_CATALOG[step.id].threshold?.min
  if (step.threshold !== undefined && min !== undefined && step.threshold < min) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${step.id}: threshold must be at least ${min}`, path: ['threshold'] });
  }
  if (step.model !== undefined && step.id !== 'llmlingua-2') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${step.id}: this optimizer runs on no model`, path: ['model'] });
  }
});

// steps order = execution order; each optimizer id may appear at most once.
export const optimizerConfigSchema = z.object({
  steps: z.array(optimizerStepSchema),
}).superRefine((cfg, ctx) => {
  const seen = new Set<string>();
  cfg.steps.forEach((step, i) => {
    if (seen.has(step.id)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `duplicate optimizer step: ${step.id}`, path: ['steps', i, 'id'] });
    }
    seen.add(step.id);
  });
});

// Compactor (ROUT-729). policies order = execution order; each id at most once.
// That summaryModelId exists among the models is checked by the route: it needs an async registry read.
// enabled is required (ROUT-926): a client that omits it gets a 400, never a silent switch-off. Off keeps the block.
export const compactorConfigSchema = z.object({
  enabled: z.boolean(),
  contextCheck: z.boolean().optional(),
  mode: z.enum(['never', 'if-needed', 'over-threshold', 'always']),
  targetPercent: z.number().min(10).max(100).optional(),
  // ROUT-866: removed. Rejected, not dropped in silence: turn the policies on or off instead.
  allowedClasses: z.unknown().optional().refine((v) => v === undefined, { message: 'removed: turn the policies on or off instead' }),
  summaryModelId: z.string().min(1).optional(),
  summaryFallbackModelIds: z.array(z.string().min(1)).max(10).optional(),
  policies: z.array(z.object({
    id: z.enum(COMPACTOR_POLICY_IDS),
    enabled: z.boolean(),
    keep: z.number().int().min(0).optional(),
  })),
}).superRefine((cfg, ctx) => {
  const seen = new Set<string>();
  cfg.policies.forEach((p, i) => {
    if (seen.has(p.id)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `duplicate compactor policy: ${p.id}`, path: ['policies', i, 'id'] });
    seen.add(p.id);
  });
  // The summary model is checked only while the compactor is on: switching it off must always succeed.
  if (cfg.enabled && cfg.policies.some(p => p.id === 'llm-summary' && p.enabled) && !cfg.summaryModelId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'summaryModelId is required when llm-summary is enabled', path: ['summaryModelId'] });
  }
  const fb = cfg.summaryFallbackModelIds ?? [];
  if (new Set(fb).size !== fb.length || (cfg.summaryModelId && fb.includes(cfg.summaryModelId))) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'summaryFallbackModelIds must not repeat a model or the summary model', path: ['summaryFallbackModelIds'] });
});

// Response rewrite (ROUT-562). That modelId exists among the models is checked by the route: it needs an async registry read.
export const rewriteConfigSchema = z.object({
  enabled: z.boolean(),
  backend: z.enum(REWRITE_BACKENDS).optional(),
  modelId: z.string().min(1).optional(),
  fallbackModelIds: z.array(z.string().min(1)).max(10).optional(),
  intensity: z.enum(REWRITE_INTENSITIES).optional(),
  timeoutMs: z.number().int().min(1000).max(300_000).optional(),
  maxInputChars: z.number().int().min(100).max(1_000_000).optional(),
  maxOutputChars: z.number().int().min(100).max(1_000_000).optional(),
  maxExtraCostUsd: z.number().min(0).optional(),
  streamBufferMaxChars: z.number().int().min(100).max(1_000_000).optional(),
  streamBufferTimeoutMs: z.number().int().min(1000).max(600_000).optional(),
}).superRefine((cfg, ctx) => {
  if (cfg.enabled && !cfg.modelId) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'modelId is required when the rewrite is enabled', path: ['modelId'] });
  const fb = cfg.fallbackModelIds ?? [];
  if (new Set(fb).size !== fb.length || (cfg.modelId && fb.includes(cfg.modelId))) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'fallbackModelIds must not repeat a model or the main model', path: ['fallbackModelIds'] });
});

// Auxiliary requests of a router (ROUT-1220). That every id is a known chat model is checked by the route (async registry read).
export const auxiliaryRequestsSchema = z.object({
  enabled: z.boolean(),
  serveWith: z.enum(AUXILIARY_SERVE_WITH).optional(),
  modelIds: z.array(z.string().min(1)).optional(),
}).strict().superRefine((cfg, ctx) => {
  const ids = cfg.modelIds ?? [];
  if (cfg.modelIds !== undefined && new Set(ids).size !== ids.length) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'modelIds must not repeat a model', path: ['modelIds'] });
  if (cfg.serveWith === 'client-model' && cfg.modelIds !== undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'modelIds is only used with serveWith "models"', path: ['modelIds'] });
  if (!cfg.enabled) return;
  if (!cfg.serveWith) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'serveWith is required when auxiliary requests are enabled', path: ['serveWith'] });
  if (cfg.serveWith === 'models' && ids.length === 0) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'modelIds needs at least one model with serveWith "models"', path: ['modelIds'] });
});

/** Config of the `context` routing policy (ContextPolicyConfig). Shared by router and profile validation. */
export const contextPolicyConfigSchema = z.object({
  allowCompaction: z.boolean().optional(),
  feasibilityRatio: z.number().finite().gt(1).optional(),
  compactScore: z.number().min(0).max(1).optional(),
});

/** Config of the `quota-reserve` routing policy (QuotaReserveConfig, ROUT-573). */
export const quotaReserveConfigSchema = z.object({
  reservePercent: z.number().int().min(0).max(100).optional(),
});

/** Router field `quotaConsumptionAlert` (ROUT-1062). `enabled` is stored explicitly, false when absent. */
export const quotaConsumptionAlertSchema = z.strictObject({
  tokensPerHour: z.number().int().min(1),
  enabled: z.boolean().default(false),
});

/**
 * Router field `usageAlerts` (ROUT-1138): consumption alerts over the last 60 minutes. `enabled` is required, so an
 * alert turned off keeps its threshold.
 */
export const usageAlertsSchema = z.strictObject({
  quotaRate: z.strictObject({ enabled: z.boolean(), maxTokensPerHour: z.number().int().min(1) }).optional(),
  cacheWrites: z.strictObject({ enabled: z.boolean(), maxTokensPerMessage: z.number().int().min(1) }).optional(),
});

const dateQuery = z.string().refine(v => !Number.isNaN(Date.parse(v)), 'expected a date');

/** Query of `GET /api/usage/quota-consumption` (ROUT-1062): the periods of /api/usage. */
export const quotaConsumptionQuerySchema = z.object({
  period: z.enum(['daily', 'weekly', 'monthly', 'all', 'custom']).default('daily'),
  from: dateQuery.optional(),
  to: dateQuery.optional(),
  routerId: z.string().optional(),
  routerIds: z.string().optional(),
  tokenIds: z.string().optional(),
  experimentIds: z.string().optional(),
});

/** Query of `GET /api/usage/aggregate` (ROUT-1100): the filters and periods of /api/usage, plus the grouping and the comparison window. */
export const usageAggregateQuerySchema = z.object({
  groupBy: z.enum(USAGE_GROUP_BY),
  period: z.enum(['daily', 'weekly', 'monthly', 'all', 'custom']).default('monthly'),
  from: dateQuery.optional(),
  to: dateQuery.optional(),
  compare: z.literal('previous').optional(),
  compareFrom: dateQuery.optional(),
  compareTo: dateQuery.optional(),
  routerId: z.string().optional(),
  routerIds: z.string().optional(),
  modelIds: z.string().optional(),
  tokenIds: z.string().optional(),
  experimentIds: z.string().optional(),
  callType: z.string().optional(),
  requestType: z.string().optional(),
  auxiliary: z.string().optional(),
  outcome: z.string().optional(),
  endUserId: z.string().optional(),
  sessionId: z.string().optional(),
  cacheSwitch: z.string().optional(),
});

/** `llm` routing policy: the whole time budget of the policy (ROUT-1118); the models live in `routingModelId` / `fallbackModelIds`. */
export const llmPolicyConfigSchema = z.object({
  timeoutMs: z.number().int().min(LLM_ROUTING_TIMEOUT_MIN_MS).max(LLM_ROUTING_TIMEOUT_MAX_MS).optional(),
  /** Cache marker on the routing memory register (ROUT-1409); absent = off. */
  memoryCacheTtl: z.enum(['off', '5m', '1h']).optional(),
});

/**
 * Invalid fields of the policy configs in a router's policies (`context`, `llm`, `quota-reserve`, `window-pacing`, `quota-throttle`), as
 * `policies[i].config.<field>` paths of the error contract. Empty = valid. The flat-contract rules (`window-pacing`, `quota-throttle`)
 * come from shared `policyConfigIssues` (the CLI and the dashboard use the same function).
 */
export function policyConfigFields(policies: RoutingPolicy[] | undefined): { path: string; message: string }[] {
  if (!Array.isArray(policies)) return [];
  const out: { path: string; message: string }[] = [];
  policies.forEach((p, i) => {
    const base = `policies[${i}].config`;
    // inertia first: an enabled entry without config still needs its mode (ROUT-1270).
    if (p?.type === 'inertia') {
      inertiaPolicyIssues(p).forEach(is => out.push({ path: is.path ? `${base}.${is.path}` : base, message: is.message }));
      return;
    }
    if (p?.config === undefined || p.config === null) return;
    if (p.type === 'context') {
      const r = contextPolicyConfigSchema.safeParse(p.config);
      if (!r.success) r.error.issues.forEach(is => out.push({ path: [base, ...is.path].join('.'), message: is.message }));
    } else if (p.type === 'llm') {
      const r = llmPolicyConfigSchema.safeParse(p.config);
      if (!r.success) r.error.issues.forEach(is => out.push({ path: [base, ...is.path].join('.'), message: is.message }));
    } else if (p.type === 'quota-reserve') {
      const r = quotaReserveConfigSchema.safeParse(p.config);
      if (!r.success) r.error.issues.forEach(is => out.push({ path: [base, ...is.path].join('.'), message: is.message }));
    } else {
      policyConfigIssues(p.type, p.config)?.forEach(is => out.push({ path: is.path ? `${base}.${is.path}` : base, message: is.message }));
    }
  });
  return out;
}

/** 400 body (error contract) for the invalid policy configs of a router, or null when valid. */
export function policyConfigErrorBody(policies: RoutingPolicy[] | undefined): { error: 'validation_failed'; message: string; fields: { path: string; message: string }[] } | null {
  const fields = policyConfigFields(policies);
  return fields.length === 0 ? null : { error: 'validation_failed', message: `Invalid policy config: ${fields.map(f => `${f.path}: ${f.message}`).join('; ')}`, fields };
}

/**
 * 400 body of the management API error contract (ARCHITECTURE §4) for a failed zod
 * parse: `fields[].path` is dotted with `[i]` for indexes, optionally under `prefix`.
 */
export function validationFailedBody(message: string, error: z.ZodError, prefix?: string): { error: 'validation_failed'; message: string; fields: { path: string; message: string }[] } {
  return {
    error: 'validation_failed',
    message,
    fields: error.issues.map(i => ({
      path: [...(prefix ? [prefix] : []), ...i.path].reduce<string>((acc, seg) => typeof seg === 'number' ? `${acc}[${seg}]` : acc ? `${acc}.${String(seg)}` : String(seg), ''),
      message: i.message,
    })),
  };
}

/** ROUT-1235: an old sentence error of the router and profile routes with the error contract's `fields` added; `error` keeps the sentence its clients read. */
export const withFields = (error: string, paths: string[], message: string, code?: 'validation_failed') => ({ error, ...(code ? { code } : {}), fields: paths.map(path => ({ path, message })) });

/**
 * The 400 body for a cost whose time-of-day windows are invalid (ROUT-1041), or null. One check shared with
 * /api/models and /api/instances (`validatePricingSchedule`); every problem is listed in `fields`.
 */
export function pricingScheduleError(cost: TokenCost | undefined): { error: string; message: string; fields: { path: string; message: string }[] } | null {
  const issues = validatePricingSchedule(cost);
  if (!issues.length) return null;
  const first = issues.find(i => i.code === 'validation_failed') ?? issues[0]!;
  return { error: first.code, message: first.message, fields: issues.map(({ path, message }) => ({ path, message })) };
}
