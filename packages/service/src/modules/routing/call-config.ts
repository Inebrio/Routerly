import { z } from 'zod';
import {
  callSettingSupport,
  callTierFor,
  requestedOutputTokens,
  CALL_POLICY_MODES,
  effectiveCallThresholds,
  validateCallConfig,
  CALL_MAX_OUTPUT_TOKENS_MAX,
  CALL_MAX_OUTPUT_TOKENS_MIN,
  CALL_SETTINGS,
  CALL_POLICY_TYPES,
  type AppliedCallConfig,
  type CallConfig,
  type CallSettingId,
  type CallSettings,
  type CallSettingSkip,
  type CallTier,
  type ChatCompletionRequest,
  type ModelConfig,
  type RoutingProfile,
  callConfigInactiveReason,
  callValueRanges,
  normalizeProposedValue,
  effectiveCallPolicies,
  CALL_MODEL_POLICY_TYPES,
  CALL_TIERS,
  type CallEffortReason,
  type CallLevel,
} from '@routerly/shared';
import { toolsEffortApplies } from '../provider/compat/tools-effort.js';
import { estimateInputTokens } from './request-content.js';
import type { CallPolicyOutcome } from './call-config-policies.js';

/**
 * Call configuration: per router / routing profile, opt-in choice of reasoning effort,
 * output token cap and verbosity by request complexity.
 *
 * Invariant: with no resolved config, or `enabled: false`, nothing in this file reads or
 * writes the request. Everything here is pure; the writers live in the provider adapters
 * and verbatim forwarders and only run when an `AppliedCallConfig` reached them.
 */

// ─── Schema (management API) ─────────────────────────────────────────────────

const levelSchema = z.enum(['low', 'medium', 'high']);
const policySchema = z.enum(['keep', 'override']);
const thresholdSchema = z.number().int().positive();

const settingsSchema = z
  .object({
    effort: levelSchema.optional(),
    maxOutputTokens: z
      .number()
      .int()
      .min(CALL_MAX_OUTPUT_TOKENS_MIN)
      .max(CALL_MAX_OUTPUT_TOKENS_MAX)
      .optional(),
    verbosity: levelSchema.optional(),
  })
  .strict();

export const callConfigSchema = z
  .object({
    enabled: z.boolean(),
    clientValues: z
      .object({
        effort: policySchema.optional(),
        maxOutputTokens: policySchema.optional(),
        verbosity: policySchema.optional(),
      })
      .strict()
      .optional(),
    tiers: z
      .object({
        low: settingsSchema.optional(),
        medium: settingsSchema.optional(),
        high: settingsSchema.optional(),
      })
      .strict(),
    policies: z
      .array(
        z
          .object({
            type: z.enum(CALL_POLICY_TYPES),
            enabled: z.boolean(),
            config: z.object({ model: z.string().min(1).optional(), fallbackModelIds: z.array(z.string().min(1)).optional(), timeoutMs: z.number().int().optional(), mode: z.enum(CALL_POLICY_MODES).optional() }).strict().optional(),
          })
          .strict(),
      )
      .optional(),
    thresholds: z
      .object({ mediumFromTokens: thresholdSchema.optional(), highFromTokens: thresholdSchema.optional(), mediumFromOutputTokens: thresholdSchema.optional(), highFromOutputTokens: thresholdSchema.optional() })
      .strict()
      .optional(),
    fixedEffortPerTask: z.boolean().optional(),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    if (cfg.enabled && cfg.policies === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['policies'],
        message: 'policies is required when the call configuration is enabled: there is no default policy any more. Send [] for none or list the policies to use.',
      });
    }
    for (const i of validateCallConfig(cfg as CallConfig)) ctx.addIssue({ code: 'custom', path: i.path.split('.'), message: i.message });
  });

// ─── Decision (per request) ──────────────────────────────────────────────────

export interface CallDecision {
  tier: CallTier;
  source: 'router' | 'profile';
  config: CallConfig;
  /** The tier's configured settings. */
  desired: CallSettings;
  signals: { estimatedInputTokens: number; hasTools: boolean; messageCount: number; requestedOutputTokens?: number };
  thresholds: { mediumFromTokens: number; highFromTokens: number; mediumFromOutputTokens?: number; highFromOutputTokens?: number };
  /** What each policy answered (ROUT-841); absent when the decision came from the mechanical tier alone. */
  policies?: CallPolicyOutcome[];
  /** Weighted-mean score per tier. */
  scores?: Record<string, number>;
  abstained?: string[];
  /** No policy gave a usable answer: the mechanical tier was used as is. */
  fallback?: true;
  /** At least one policy in `values` mode answered: `desired` is the weighted combination, not the tier's column. */
  valuesCombined?: true;
  /** Non-blocking advice on the final result (same codes as the configuration screen). */
  warnings?: 'low_tier_high_effort'[];
  /** fixedEffortPerTask on: where `desired.effort` came from (ROUT-1132). */
  effortReason?: CallEffortReason;
}

/**
 * Whether the configuration still admits an effort a task remembered (ROUT-1132): a value one of the tier columns
 * holds (null = a column with no effort), or, with a model policy in `values` mode, a level inside the columns' range.
 */
export function callEffortAdmitted(config: CallConfig, value: CallLevel | null): boolean {
  if (CALL_TIERS.some(t => (config.tiers[t]?.effort ?? null) === value)) return true;
  if (value === null) return false;
  const values = effectiveCallPolicies(config).some(p => p.enabled && CALL_MODEL_POLICY_TYPES.includes(p.type) && p.config?.mode === 'values');
  if (!values) return false;
  const check = normalizeProposedValue('effort', value, callValueRanges(config));
  return check.value !== undefined && check.adjusted === undefined;
}

/**
 * fixedEffortPerTask (ROUT-1132): the round's decision with the task's effort. A round that opens the task, a
 * continuation with nothing remembered (expired, lost, or no turn anchor) or with a value the configuration no longer
 * admits keep the round's own effort; otherwise the remembered one replaces it. Only the effort: the cap and
 * verbosity stay the round's.
 */
export function withTaskEffort(
  decision: CallDecision,
  task: { continuation: boolean; key?: string },
  remembered: { effort?: CallLevel | null } | undefined,
): CallDecision {
  const reason = (r: CallEffortReason): CallDecision => ({ ...decision, effortReason: r });
  if (!task.continuation) return reason('first_round');
  const effort = remembered?.effort;
  if (effort === undefined) return reason('not_remembered');
  if (!callEffortAdmitted(decision.config, effort)) return reason('changed');
  const { effort: _own, ...rest } = decision.desired;
  return { ...decision, desired: effort === null ? rest : { ...rest, effort }, effortReason: 'remembered' };
}

/**
 * The enabled call configuration for a request, or undefined when none applies. A bound
 * routing profile wins entirely over the router's own config (no field merge); the
 * ephemeral `custom` profile already carries the router's config.
 */
export function pickCallConfig(profile: RoutingProfile): { config: CallConfig; source: 'router' | 'profile' } | undefined {
  const config = profile.callConfig;
  // Off, or on with no policy turned on (ROUT-306): the request goes through untouched, like a disabled config.
  if (!config || callConfigInactiveReason(config) !== null) return undefined;
  return { config, source: profile.id === 'custom' ? 'router' : 'profile' };
}

/** high from `highFromTokens`; medium from `mediumFromTokens` or when tools are present; low otherwise. */
export function decideCallTier(
  request: ChatCompletionRequest,
  config: CallConfig,
  source: 'router' | 'profile',
): CallDecision {
  const { mediumFromOutputTokens, highFromOutputTokens } = config.thresholds ?? {};
  const thresholds = {
    ...effectiveCallThresholds(config),
    ...(mediumFromOutputTokens !== undefined ? { mediumFromOutputTokens } : {}),
    ...(highFromOutputTokens !== undefined ? { highFromOutputTokens } : {}),
  };
  const estimatedInputTokens = estimateInputTokens(request);
  const hasTools = Array.isArray(request.tools) && request.tools.length > 0;
  const requested = requestedOutputTokens(request);
  const tier = callTierFor(estimatedInputTokens, hasTools, config, requested);
  return {
    tier,
    source,
    config,
    desired: config.tiers[tier] ?? {},
    signals: { estimatedInputTokens, hasTools, messageCount: request.messages?.length ?? 0, ...(requested !== undefined ? { requestedOutputTokens: requested } : {}) },
    thresholds,
  };
}

// ─── Capability gating (per candidate model) ─────────────────────────────────

function supports(setting: CallSettingId, model: ModelConfig): boolean {
  return callSettingSupport(setting, model).supported;
}

function validValue(setting: CallSettingId, value: unknown): boolean {
  if (setting === 'maxOutputTokens') {
    return Number.isInteger(value) && (value as number) >= CALL_MAX_OUTPUT_TOKENS_MIN && (value as number) <= CALL_MAX_OUTPUT_TOKENS_MAX;
  }
  return value === 'low' || value === 'medium' || value === 'high';
}

// ─── Client-sent detection (reads the original body, never writes it) ────────

export type ClientSent = Record<CallSettingId, boolean>;
export type CallShape = 'chat' | 'responses' | 'anthropic';

const obj = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : undefined;

/** What the client asked for, as values (ROUT-1102). An absent field is absent here: never a default. */
export interface ClientRequestSettings {
  effort?: string;
  maxOutputTokens?: number;
  verbosity?: string;
}

const present = <T>(v: T | undefined | null): v is T => v !== undefined && v !== null;

/**
 * The single reader of the settings the client sent, per body shape. Both the trace fact
 * (`request:received`) and the detection of client-sent settings below come from here.
 */
export function clientRequestSettings(original: unknown, shape: CallShape): ClientRequestSettings {
  const b = obj(original) ?? {};
  const out: Record<string, unknown> = {};
  const set = (key: keyof ClientRequestSettings, v: unknown): void => { if (present(v)) out[key] = v; };
  switch (shape) {
    case 'responses':
      set('effort', obj(b.reasoning)?.effort);
      set('verbosity', obj(b.text)?.verbosity);
      set('maxOutputTokens', b.max_output_tokens);
      break;
    case 'anthropic':
      set('effort', obj(b.output_config)?.effort);
      set('maxOutputTokens', b.max_tokens);
      break;
    default:
      set('effort', b.reasoning_effort);
      set('verbosity', b.verbosity);
      set('maxOutputTokens', present(b.max_completion_tokens) ? b.max_completion_tokens : b.max_tokens);
  }
  return out as ClientRequestSettings;
}

export function clientSentSettings(original: unknown, shape: CallShape): ClientSent {
  const s = clientRequestSettings(original, shape);
  return {
    effort: present(s.effort),
    verbosity: present(s.verbosity),
    maxOutputTokens: present(s.maxOutputTokens),
  };
}

/**
 * Trace fact `request:received` (ROUT-1102): what the client sent, read from its body before any
 * optimizer, compactor or routing step. Counts and settings only, never the text of a message.
 */
export function requestReceivedDetails(
  original: unknown,
  shape: CallShape,
  facts: { messageCount: number; stream: boolean; estimatedInputTokens: number; estimatePartial?: boolean },
): Record<string, unknown> {
  const b = obj(original) ?? {};
  const thinking = obj(b.thinking)?.type;
  return {
    shape,
    ...(typeof b.model === 'string' ? { model: b.model } : {}),
    messageCount: facts.messageCount,
    toolCount: Array.isArray(b.tools) ? b.tools.length : 0,
    stream: facts.stream,
    estimatedInputTokens: facts.estimatedInputTokens,
    // True when the estimate left content out (images, documents, redacted thinking), ROUT-1297.
    ...(facts.estimatePartial !== undefined ? { estimatePartial: facts.estimatePartial } : {}),
    ...clientRequestSettings(original, shape),
    ...(typeof thinking === 'string' ? { thinking } : {}),
  };
}

/** Applies the decision to one candidate model: what is sent, what is skipped and why. */
export function resolveForModel(
  decision: CallDecision,
  clientSent: ClientSent,
  model: ModelConfig,
  request?: unknown,
): { applied: CallSettings; skipped?: CallSettingSkip[] } {
  const applied: Record<string, unknown> = {};
  const skipped: CallSettingSkip[] = [];
  for (const setting of CALL_SETTINGS) {
    const value = decision.desired[setting];
    if (value === undefined) continue;
    if (!validValue(setting, value)) skipped.push({ setting, reason: 'invalid' });
    else if (!supports(setting, model)) skipped.push({ setting, reason: 'unsupported' });
    // The model takes no effort with tools (compat rule, ROUT-1127): the call goes without it, whatever the client sent.
    else if (setting === 'effort' && toolsEffortApplies(model, request)) skipped.push({ setting, reason: 'tools_unsupported' });
    else if (clientSent[setting] && (decision.config.clientValues?.[setting] ?? 'keep') === 'keep') {
      skipped.push({ setting, reason: 'client_kept' });
    } else applied[setting] = value;
  }
  return { applied: applied as CallSettings, ...(skipped.length > 0 ? { skipped } : {}) };
}

/** Minimal context view the per-attempt resolver needs (ProxyContext satisfies it). */
export interface CallDecisionContext {
  callDecision?: CallDecision;
  attempt?: { model: ModelConfig };
  original: unknown;
  protocol: 'openai' | 'anthropic';
  responsesApi?: boolean;
}

/** Per-attempt application: re-evaluated for every fallback candidate, nothing is cached. */
export function resolveAttemptCallConfig(ctx: CallDecisionContext): AppliedCallConfig | undefined {
  const decision = ctx.callDecision;
  if (!decision || !ctx.attempt) return undefined;
  const shape: CallShape = ctx.protocol === 'anthropic' ? 'anthropic' : ctx.responsesApi ? 'responses' : 'chat';
  return {
    tier: decision.tier,
    source: decision.source,
    ...resolveForModel(decision, clientSentSettings(ctx.original, shape), ctx.attempt.model, ctx.original),
    ...(decision.valuesCombined ? { valuesCombined: true as const } : {}),
    ...(decision.effortReason ? { effortReason: decision.effortReason } : {}),
  };
}

/** Trace entry A body: the decision plus a per-candidate preview in ranked order. */
export function callConfigTraceDetails(
  decision: CallDecision,
  ranked: { id: string; model: ModelConfig | undefined }[],
  request: ChatCompletionRequest,
): Record<string, unknown> {
  const sent = clientSentSettings(request, 'chat');
  return {
    tier: decision.tier,
    source: decision.source,
    signals: decision.signals,
    thresholds: decision.thresholds,
    ...(decision.policies ? { policies: decision.policies } : {}),
    ...(decision.scores ? { scores: decision.scores } : {}),
    ...(decision.abstained ? { abstained: decision.abstained } : {}),
    ...(decision.fallback ? { fallback: true } : {}),
    ...(decision.valuesCombined ? { valuesCombined: true } : {}),
    ...(decision.warnings ? { warnings: decision.warnings } : {}),
    ...(decision.effortReason ? { effortReason: decision.effortReason } : {}),
    desired: decision.desired,
    perModel: ranked.flatMap(({ id, model }) =>
      model ? [{ model: id, ...resolveForModel(decision, sent, model, request) }] : [],
    ),
  };
}

/** 400 body for an invalid callConfig, in the management API error contract (ARCHITECTURE §4). */
export function invalidCallConfigBody(error: z.ZodError): { error: 'invalid_call_config'; message: string; fields: { path: string; message: string }[] } {
  return {
    error: 'invalid_call_config',
    message: 'Invalid callConfig',
    fields: error.issues.map(i => ({ path: i.path.join('.'), message: i.message })),
  };
}
