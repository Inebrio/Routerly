// ─── Config types ────────────────────────────────────────────────────────────

import type { OptimizerCallStat, OptimizerConfig } from './optimizers.js';
import type { CompactorCallStat, CompactorConfig } from './compactor.js';
import type { RewriteConfig } from './rewrite.js';
import type { DetectedDefaults, ReasoningDetectSummary, ThinkingLevel } from './reasoning.js';
import type { LegacySsoConfig } from './sso.js';
import type { AuxiliaryKind, RequestType } from './usage.js';
import type { PinReleaseReason } from './inertia.js';
import type { ResilienceState } from './resilience.js';
import type { ExperimentPickReason } from './experiments.js';
import type { ForwardedUnreadReason } from '../forwarded-formats.js';
import { isReasoningModel, supportsVerbosity } from './openai-models.js';
import { modelKind } from './model-kind.js';
import type { QuotaConsumptionAlert, UsageAlertsConfig } from './quota-consumption.js';

/** Providers the service can talk to; single source for the type and the CLI help. */
export const PROVIDERS = ['openai', 'anthropic', 'anthropic-oauth', 'openai-oauth', 'github-copilot', 'gemini', 'mistral', 'cohere', 'xai', 'ollama', 'ollama-cloud', 'custom', 'openai-web', 'anthropic-web', 'deepseek', 'groq', 'together', 'perplexity', 'azure-openai', 'bedrock', 'vertex', 'typesafe', 'fireworks', 'cerebras', 'zerogpu', 'deepinfra', 'omniroute', 'minimax'] as const;
export const API_KEY_REQUIRED_PROVIDERS = ['ollama-cloud', 'minimax'] as const;
export type Provider = typeof PROVIDERS[number];

export type ProviderId = string;

// ─── Privacy metadata (per-connection retention, training, region) ───────────

export const PRIVACY_CLAIM_DEFAULT_VALIDITY_DAYS = 365;
export type PrivacyProperty = 'retention' | 'training' | 'region';
/** 'verified' = checked against the provider's published terms / contract / DPA for this plan+endpoint.
 *  'operator' = the operator's own account setting or assertion (e.g. data controls toggled in the console). */
export type PrivacySource = 'verified' | 'operator';
export interface PrivacyClaim<T extends string> {
  value: T;
  source: PrivacySource;
  /** ISO date (YYYY-MM-DD or full ISO), required. */
  verifiedAt: string;
  /** ISO date; absent = verifiedAt + PRIVACY_CLAIM_DEFAULT_VALIDITY_DAYS. */
  expiresAt?: string;
  /** URL or note, max 500 chars, never a secret. */
  reference?: string;
}
/** Absent property = unknown. */
export interface PrivacyMetadata {
  retention?: PrivacyClaim<'zero' | 'retained'>;
  training?: PrivacyClaim<'excluded' | 'used'>;
  /** Processing region code, /^[a-z0-9-]{2,32}$/ */
  region?: PrivacyClaim<string>;
}
export interface PrivacyRequirements {
  /** retention must be 'zero' */
  zeroRetention?: boolean;
  /** training must be 'excluded' */
  noTraining?: boolean;
  /** Non-empty when present; region must be one of these (exact). Each /^[a-z0-9-]{2,32}$/ */
  regions?: string[];
  /** 'operator' claims do not satisfy */
  verifiedOnly?: boolean;
}
export type PrivacyReason =
  | `${PrivacyProperty}_${'unknown' | 'expired' | 'unverified' | 'mismatch'}`
  | 'passthrough_unverifiable';

export type PrivacyClaimView = PrivacyClaim<string> & { origin: 'connection' | 'model'; expired: boolean };

/** Response of `GET /api/routers/:id/privacy`. */
export interface RouterPrivacyDiagnostics {
  requirements: {
    /** Merged: router + bound routing profile + orchestrator when applicable. */
    effective: PrivacyRequirements;
    /** The router's own. */
    router: PrivacyRequirements | null;
    /** Only when a routing profile is bound. */
    profile?: { id: string; label: string; value: PrivacyRequirements | null };
    active: boolean;
  };
  destinations: Array<{
    modelId: string;
    /** Only for an orchestrator: the candidate router owning the model. */
    routerId?: string;
    role: 'candidate' | 'routing-llm' | 'guardrail' | 'semantic-intent' | 'call-config' | 'decision-policy' | 'ranking-decision' | 'auxiliary-requests';
    /** Always true when requirements are not active. */
    eligible: boolean;
    /** Empty when eligible. */
    reasons: PrivacyReason[];
    /** Absent property = unknown. */
    claims: { retention?: PrivacyClaimView; training?: PrivacyClaimView; region?: PrivacyClaimView };
  }>;
  /** Only for a passthrough-kind router with active requirements. */
  passthrough?: { eligible: false; reason: 'passthrough_unverifiable' };
  /**
   * How many request destinations (role candidate) are eligible. `blocking` = requirements active, candidates
   * exist, none eligible: the router answers every request with a refusal. Other roles only lose their feature.
   */
  summary?: { candidates: number; eligibleCandidates: number; otherExcluded: number; blocking: boolean };
}

export interface ProviderConnection {
  id: string;
  providerId: ProviderId;
  /**
   * Upstream provider behind a `custom` connection, e.g. `deepseek`. Free text: it names
   * the service the endpoint belongs to, exactly like the custom provider name on the model
   * form. Dispatch still happens on `providerId`, so the adapter stays the custom one.
   */
  providerName?: string;
  label: string;
  credentials: Record<string, unknown>;
  endpoint?: string;
  enabled: boolean;
  /** Declared privacy properties of this connection (plan/endpoint). */
  privacy?: PrivacyMetadata;
  /** Load and track this provider's models from the catalog. Absent = off (existing connections never auto-load). */
  catalogSync?: boolean;
  /** Upstream model ids the catalog sync already offered on this connection; a deleted model is not re-added. */
  catalogSeen?: string[];
  /** Real-quota sources of this connection (ROUT-570). Absent = headers on, nothing declared. */
  quota?: ConnectionQuota;
  /**
   * Explicit quota flag (ROUT-1059): `true` = its models draw on a quota (a plan, a subscription);
   * `false` = pay-per-use even when the provider or a declared window says otherwise. Absent = decided
   * by `quotaModelReason` (subscription providers, declared non-rolling windows). Read only through it.
   */
  quotaBased?: boolean;
  /**
   * Equivalent price of this connection's quota models, read ONLY by the `cheapest` and `decision` policies (ROUT-1061, ROUT-1049).
   * Absent = the public pay-per-use price of each model. Never used for costs, budgets or savings.
   */
  quotaCost?: QuotaCost;
}

/** An equivalent price in USD per 1M tokens (see `ProviderConnection.quotaCost`). */
export interface QuotaCost {
  inputPerMillion: number;
  outputPerMillion: number;
}

/** Where a quota value comes from, in order of preference. `provider` is a read of the provider's own endpoint: see docs/reference/quota-sources.md. */
export type QuotaOrigin = 'provider' | 'header' | 'declared' | 'measured';

/** Kind of a quota window; derived from its key, see `quotaWindowKind`. `balance` = prepaid money left, with no reset (ROUT-1366). */
export type QuotaWindowKind = 'session' | 'daily' | 'weekly' | 'monthly' | 'rolling' | 'balance';

/** Unit of a quota window: share of the allowance, requests, tokens, money or provider-specific units. */
export type QuotaUnit = 'percent' | 'requests' | 'tokens' | 'usd' | 'units';

/**
 * One reading of one provider quota window, whatever its source (ROUT-570).
 * `remaining = limit - used`. `validUntil` absent = valid until replaced (measured).
 */
export interface QuotaReading {
  /** Window key, the same as `Limit.providerWindow` (`unified-5h`, `requests`, ...). */
  window: string;
  kind: QuotaWindowKind;
  unit: QuotaUnit;
  limit: number;
  used: number;
  remaining: number;
  /** When the provider resets the window (ISO); absent when unknown. */
  resetsAt?: string;
  /** When the value was read (ISO). */
  readAt: string;
  /** After this instant the reading is expired and the next source answers (ISO). */
  validUntil?: string;
  origin: QuotaOrigin;
  /** `balance` only: the provider reports what is left, so `limit` is the highest balance seen since the last top-up. */
  limitDerived?: boolean;
}

/** The reading that answered for a window after the source chain; `origin` is the trace's `quota_source`. */
export interface QuotaWindowStatus extends QuotaReading {
  /** A preferred source had a value that was no longer valid, so a lower one answered. */
  stale: boolean;
  /**
   * What the router's `quota-throttle` policy applies to this window (ROUT-1397). Response-only, on the
   * quota reads that name a router: `cap` and `paceMark` in percent of the window, `pacePerHour` in
   * percent per hour, `grant` the share of requests let through (0..1).
   */
  throttle?: { cap: number; pacePerHour?: number; paceMark?: number; grant?: number };
}

/** Operator-declared reading of one provider window (typed in from the provider's own page). */
export interface DeclaredQuotaWindow {
  /** Window key, the same as `Limit.providerWindow` (`unified-5h`, `unified-7d`, `requests`, ...). */
  window: string;
  unit: 'percent' | 'units';
  /** Consumed so far, in `unit`. */
  used: number;
  /** Allowance in `unit`; omitted for `percent` (the limit is 100). */
  limit?: number;
  /** When the provider resets the window (ISO). The declaration is not used after it. */
  resetsAt?: string;
  /** When the operator read the value (ISO). */
  declaredAt: string;
  /** Seconds the declaration stays valid after `declaredAt`. Absent = 86400. */
  ttlSec?: number;
}

export interface ConnectionQuota {
  /** Read the provider's limit headers from every response. Absent = true. */
  header?: boolean;
  /** Seconds a header reading stays valid after it was read. Absent = until the provider's reset. */
  headerMaxAgeSec?: number;
  declared?: DeclaredQuotaWindow[];
  /** Key of the window that is this connection's free allowance (ROUT-571); the `quota-first` policy reads it. Absent = no free quota. */
  freeWindow?: string;
  /** How much one token of each kind weighs on the quota, relative to an input token (ROUT-1258). A component left out = from the model price. */
  weights?: QuotaWeights;
  /**
   * Percentages (integers 1-100, at most 10, no repeats) at which the connection's subscription windows
   * (`unified-5h`, `unified-7d`, `unified-7d_<family>`) raise `budget.quota_threshold_reached`; with them on,
   * `budget.quota_exhausted` and `budget.quota_reset` follow too (ROUT-1294). Absent or empty = no alert from the connection.
   */
  alertAt?: number[];
  /** Read the account's quota from the provider's own endpoint, on a timer (ROUT-1362). Absent or `enabled` not true = off. */
  provider?: ProviderQuotaReadConfig;
}

export interface ProviderQuotaReadConfig {
  enabled?: boolean;
  /** Seconds between two reads of the connection, 30-3600. Absent = 60. */
  intervalSec?: number;
  /** Seconds a read stays valid (never past the window's reset). Absent = 3 x the interval, at least 180. */
  maxAgeSec?: number;
  /** Hours of samples kept per window, 1-744. Absent = 168. */
  historyHours?: number;
}

/**
 * Why the last provider read failed. A fixed list: the provider's own text is never kept.
 * `scope` = the credential works for calls but may not read the quota endpoint.
 */
export type ProviderReadError = 'auth' | 'scope' | 'timeout' | 'network' | 'invalid_response' | 'rate_limited';

/** `unsupported` = no reader for this connection; `stale` = the last value expired; `unavailable` = never read. */
export type ProviderReadState = 'disabled' | 'unsupported' | 'ok' | 'stale' | 'unavailable';

/** State of the provider read of one connection. */
export interface ProviderReadStatus {
  state: ProviderReadState;
  /** Last successful read (ISO). */
  lastReadAt: string | null;
  nextReadAt: string | null;
  errorCategory: ProviderReadError | null;
  /** A reader exists for this connection, whether or not the read is turned on. */
  supported: boolean;
}

/** Quota weight per token kind, relative to input (numbers >= 0, 0 valid). They never make a connection quota-based: see `isQuotaModel`. */
export interface QuotaWeights {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/** Where an effective quota weight comes from: set on the connection, ratio of the model price to its input price, or unknown. */
export type QuotaWeightOrigin = 'set' | 'price' | 'unknown';

/** One effective quota weight. `value` is null only when `origin` is 'unknown'. `priceProvider`: the pay-per-use twin whose list price gave the ratio. */
export interface EffectiveQuotaWeight {
  value: number | null;
  origin: QuotaWeightOrigin;
  priceProvider?: string;
}

/** The four effective quota weights of one model of a connection (GET /api/connections/:id/quota). */
export interface EffectiveQuotaWeights {
  modelId: string;
  input: EffectiveQuotaWeight;
  output: EffectiveQuotaWeight;
  cacheRead: EffectiveQuotaWeight;
  cacheWrite: EffectiveQuotaWeight;
}

/** Window kind from a window key: `unified-5h` session, `unified-7d` weekly, `balance` (and `balance_<currency>`) balance, anything else rolling. */
export function quotaWindowKind(key: string): QuotaWindowKind {
  if (key === 'unified-5h' || key === 'session') return 'session';
  if (key === 'unified-7d' || key === 'weekly') return 'weekly';
  if (key === 'daily') return 'daily';
  if (key === 'monthly') return 'monthly';
  if (key === 'balance' || key.startsWith('balance_')) return 'balance';
  return 'rolling';
}

/** A quota that comes back with its period: not a rate limit (`rolling`) and not prepaid money (`balance`). */
export const isPeriodQuotaKind = (kind: QuotaWindowKind): boolean => kind !== 'rolling' && kind !== 'balance';

/** Providers whose real model set is local or deployment-defined: catalog sync defaults to off for them. */
export const CATALOG_SYNC_DEFAULT_OFF = ['ollama', 'custom', 'azure-openai', 'omniroute', 'openai-oauth'] as const;

/** Result of one catalog sync run on a connection (or the total of a run). */
export interface CatalogSyncSummary {
  /** Model instance ids created. */
  added: string[];
  /** Model instance ids newly flagged unavailable. */
  unavailable: string[];
  /** Model instance ids whose unavailable flag was cleared. */
  restored: string[];
  skipped: { upstreamModelId: string; reason: 'id_taken' }[];
  /** False when the provider key is missing from the catalog or the catalog is empty. */
  catalogAvailable: boolean;
  /** Reasoning probe of the connection's Ollama models (ollama/ollama-cloud only). */
  reasoning?: ReasoningDetectSummary;
}

/**
 * Name a connection identifies itself by everywhere it is referenced: the models list,
 * the connection picker on the model form, the CLI table. Two connections sharing a name
 * make those lists unreadable, so the name is unique and is generated by default.
 *
 * The generated name is a slug of what the connection connects to (the upstream name for a
 * custom connection, the provider id otherwise), with a numeric suffix when that slug is
 * already taken. A name typed by hand is kept as typed; it only has to be free.
 *
 * Shared so the dashboard can show the exact name the server would generate, instead of a
 * vague hint, and so the CLI and the API agree on what "already taken" means.
 */
function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** Trimmed, lower-cased labels; entries without a label (corrupt connections.json) are skipped. */
function normalizeLabels(labels: readonly (string | undefined)[]): string[] {
  return labels.filter((l): l is string => typeof l === 'string').map(l => l.trim().toLowerCase());
}

export function suggestConnectionLabel(
  providerId: string,
  providerName: string | undefined,
  taken: readonly (string | undefined)[],
): string {
  const base = slugify(providerName ?? '') || slugify(providerId) || 'connection';
  const used = new Set(normalizeLabels(taken));
  if (!used.has(base)) return base;
  // Bounded by the number of existing names: one of the first `taken.length + 1` is free.
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!used.has(candidate)) return candidate;
  }
}

/** True when `label` is already worn by one of `taken`, ignoring case and surrounding space. */
export function isConnectionLabelTaken(label: string, taken: readonly (string | undefined)[]): boolean {
  return normalizeLabels(taken).includes(label.trim().toLowerCase());
}

/**
 * Slug a passthrough router's `name` into its permanent `/passthrough/<slug>/...` path
 * segment, computed once at creation and never touched again (see `RouterConfig.slug`).
 * Same base+numeric-suffix disambiguation as `suggestConnectionLabel`, scoped to the slugs
 * of existing passthrough routers only.
 */
export function suggestRouterSlug(name: string, taken: readonly string[]): string {
  const base = slugify(name) || 'router';
  const used = new Set(taken.map(s => s.trim().toLowerCase()));
  if (!used.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!used.has(candidate)) return candidate;
  }
}

export interface ConformanceCaseResult {
  id: string;
  status: 'pass' | 'fail' | 'skip';
  /** Why a case failed or was skipped. */
  detail?: string;
  durationMs: number;
}

/** Outcome of the provider conformance suite for one model (ROUT-713). */
export interface ConformanceResult {
  /** ISO timestamp of the run. */
  verifiedAt: string;
  /** `conformant`: every case that ran passed; `limited`: at least one failed. A model never run is `unverified` (no result). */
  status: 'conformant' | 'limited';
  /** Capabilities proven by passing cases; a capability is `false` only when its case ran and failed. */
  verified: ModelCapabilities & { streaming?: boolean };
  cases: ConformanceCaseResult[];
}

export interface ModelInstance {
  id: string;
  connectionId: string;
  upstreamModelId: string;
  /** Absent = price not tracked (ROUT-547): the calls are never priced as 0. `0` means free. */
  cost?: TokenCost;
  contextWindow: number;
  /** Upstream call timeout in ms (default 60000) */
  timeout?: number;
  limits?: Limit[];
  capabilities?: ModelCapabilities;
  /** Last conformance suite run; written by the service only. */
  conformance?: ConformanceResult;
  /** Fields manually overridden by user; these won't auto-sync from catalog */
  fieldOverrides?: Partial<Record<CatalogField, boolean>>;
  /** Last known catalog values for catalog-trackable fields; used to show defaults in UI */
  catalogDefaults?: CatalogDefaults;
  /** What the upstream server declares about reasoning (Ollama /api/show). Written by the probe only, never by an API write. */
  detectedDefaults?: DetectedDefaults;
  /** Per-property override of the connection's privacy metadata. */
  privacy?: PrivacyMetadata;
  /** Absent = enabled. A disabled model is never routed to. */
  enabled?: boolean;
  /** Created by catalog sync. Absent = created by hand. */
  source?: 'catalog';
  /** Catalog-added and the operator has not acted on it yet (implies disabled). */
  isNew?: boolean;
  /** Set and cleared by catalog sync, only when `source === 'catalog'`. */
  unavailable?: ModelUnavailable;
  /** Who set `unavailable`: absent = the catalog sync; 'test' = a model test proved it (the sync leaves it alone). */
  unavailableBy?: 'test';
  /** Catalog sync disabled this model because it became unavailable; sync re-enables it on return. */
  autoDisabled?: boolean;
}

/** Why a catalog model cannot route: gone from the catalog, deprecated, proven missing by a test (`not_offered`), or of a kind the gateway cannot serve. */
export type ModelUnavailable = 'removed' | 'deprecated' | 'not_offered' | 'unsupported_kind';

/** Every state a model can be shown in, filtered by (`GET /api/models?status=`) and refused for. */
export const MODEL_STATUSES = ['enabled', 'disabled', 'new', 'unavailable', 'connection_disabled', 'orphan'] as const;
export type ModelStatus = (typeof MODEL_STATUSES)[number];

/** The one reading of a model's flags. When several apply, the one the operator has to fix first wins. */
export function modelStatus(m: { enabled?: boolean; isNew?: boolean; unavailable?: unknown; orphan?: boolean; connectionEnabled?: boolean }): ModelStatus {
  if (m.orphan) return 'orphan';
  if (m.unavailable) return 'unavailable';
  if (m.connectionEnabled === false) return 'connection_disabled';
  if (m.enabled === false) return m.isNew ? 'new' : 'disabled';
  return 'enabled';
}

/** Whether a model can receive traffic: the single rule for routing, lists, selection and validation. */
export function isModelRoutable(m: Parameters<typeof modelStatus>[0]): boolean {
  return modelStatus(m) === 'enabled';
}

export interface PricingTier {
  /** What dimension is being measured, e.g. "context_tokens" */
  metric: string;
  /** Threshold above which this tier's pricing applies */
  above: number;
  /** Cost per 1M input tokens in USD for this tier */
  inputPerMillion: number;
  /** Cost per 1M output tokens in USD for this tier */
  outputPerMillion: number;
  /** Cost per 1M cached tokens in USD for this tier (optional) */
  cachePerMillion?: number;
}

export interface TokenCost {
  /** Cost per 1M input tokens in USD (base / default) */
  inputPerMillion: number;
  /** Cost per 1M output tokens in USD (base / default) */
  outputPerMillion: number;
  /** Cost per 1M cached input tokens in USD (prompt cache read — Anthropic ~0.1×, OpenAI ~0.5×) */
  cachePerMillion?: number;
  /** Cost per 1M cache-write input tokens in USD (Anthropic cache creation ~1.25× base; not used by OpenAI) */
  cacheWritePerMillion?: number;
  /** Pricing overrides: when metric exceeds threshold, these prices apply instead */
  pricingTiers?: PricingTier[];
  /**
   * Time-of-day prices (ROUT-1041): while a window is active at the start of a call, its prices (and its
   * own tiers) replace the base price and `pricingTiers`. Absent or empty = the base price always applies.
   */
  pricingSchedule?: PriceWindow[];
}

export const PRICE_WINDOW_DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export type PriceWindowDay = (typeof PRICE_WINDOW_DAYS)[number];

/** One time-of-day price window, read in the local clock time of `timezone`. */
export interface PriceWindow {
  /** Name shown in the usage record and the API (e.g. "off-peak"). Absent = "<from>-<to> <timezone>". */
  label?: string;
  /** Days the window STARTS on (a window with from > to ends the next day). Absent = every day. */
  days?: PriceWindowDay[];
  /** Local start time "HH:MM", included */
  from: string;
  /** Local end time "HH:MM" or "24:00", excluded. from > to crosses midnight. */
  to: string;
  /** IANA timezone, e.g. "UTC", "Asia/Shanghai" (all windows of a model share it) */
  timezone: string;
  inputPerMillion: number;
  outputPerMillion: number;
  /** Absent = cache reads bill at this window's input price */
  cachePerMillion?: number;
  /** Absent = cache writes bill at this window's input price */
  cacheWritePerMillion?: number;
  /** The window's own tiers; required when the model has pricingTiers */
  pricingTiers?: PricingTier[];
}

/** Fields in ModelConfig that can be sourced from and auto-synced with the provider catalog */
export type CatalogField = 'inputPerMillion' | 'outputPerMillion' | 'cachePerMillion' | 'cacheWritePerMillion' | 'pricingTiers' | 'pricingSchedule' | 'contextWindow' | 'capabilities';

/** Last known catalog values for auto-synced fields (used to show defaults in UI) */
export interface CatalogDefaults {
  inputPerMillion?: number;
  outputPerMillion?: number;
  cachePerMillion?: number;
  cacheWritePerMillion?: number;
  pricingTiers?: PricingTier[];
  pricingSchedule?: PriceWindow[];
  contextWindow?: number;
  capabilities?: ModelCapabilities;
  /** Request body parameters the model rejects; the OpenAI adapter removes them before forwarding. */
  stripParams?: string[];
  /** Where each catalog capability value comes from (URL of the provider page). Absent key = source not declared. */
  capabilitySources?: Partial<Record<CapabilityKey, string>>;
  /** Usage limits the catalog declares for the model, each with its `reference` (source). Used when the model has no limits of its own. */
  limits?: Limit[];
}

/** What dimension is being measured for a limit. `provider_units`: provider-defined units (e.g. premium requests), calls x `unitsPerCall`. */
export type LimitMetric = 'cost' | 'calls' | 'input_tokens' | 'output_tokens' | 'total_tokens' | 'provider_units';

/**
 * How a limit override at a given level interacts with parent limits.
 * - 'replace': this level's limits completely replace the parent's (default)
 * - 'extend':  this level's limits are stacked on top of the parent's (all must pass)
 * - 'disable': explicitly disables all limits at this level, ignoring the parent entirely
 */
export type LimitsMode = 'replace' | 'extend' | 'disable';

/**
 * Calendar-fixed periods — the window resets at a natural boundary.
 * e.g. 'daily' = 00:00:00 → 23:59:59 of the current day
 */
export type LimitPeriod = 'hourly' | 'daily' | 'weekly' | 'monthly' | 'yearly';

/** Time unit for rolling (sliding) windows */
export type RollingUnit = 'second' | 'minute' | 'hour' | 'day' | 'week' | 'month';

/**
 * A single usage limit rule.
 * Two window modes:
 *  - 'period': calendar-fixed (e.g., daily resets at midnight every day)
 *  - 'rolling': sliding window of the last N units (e.g., last 24 hours)
 *
 * Examples:
 *   { metric: 'cost',         windowType: 'period',  period: 'daily',  value: 5    }  → max $5/day (resets at midnight)
 *   { metric: 'cost',         windowType: 'rolling', rollingAmount: 24, rollingUnit: 'hour', value: 5 }  → max $5 in any 24 h window
 *   { metric: 'calls',        windowType: 'period',  period: 'monthly', value: 1000 }  → max 1000 calls/month
 *   { metric: 'calls',        windowType: 'rolling', rollingAmount: 60, rollingUnit: 'second', value: 10 }  → max 10 req/min
 *   { metric: 'input_tokens', windowType: 'period',  period: 'daily',  value: 500000 }  → max 500k input tokens/day
 *   { metric: 'total_tokens', windowType: 'rolling', rollingAmount: 1, rollingUnit: 'hour', value: 200000 }  → max 200k tokens per hour
 */
export interface Limit {
  metric: LimitMetric;
  /** 'period': calendar-fixed boundary, 'rolling': sliding window */
  windowType: 'period' | 'rolling' | 'session' | 'days';
  /** 'session': fixed duration in hours, starting at the first use after the previous session ended (e.g. 5) */
  sessionHours?: number;
  /** 'days': length in days of each period (e.g. 7, 30) */
  periodDays?: number;
  /** 'days': ISO date the first period starts at; periods repeat every `periodDays` from here */
  anchorDate?: string;
  /** Calendar period — used when windowType === 'period' */
  period?: LimitPeriod;
  /** Number of units for rolling window — used when windowType === 'rolling' */
  rollingAmount?: number;
  /** Time unit for rolling window — used when windowType === 'rolling' */
  rollingUnit?: RollingUnit;
  value: number;
  /** 'provider_units': units one call consumes (e.g. a premium-request multiplier). Default 1. */
  unitsPerCall?: number;
  /** 'global': usage counted across every router (a provider quota is shared). Default: per router. */
  scope?: 'router' | 'global';
  /** Provider-reported window this limit mirrors (e.g. 'unified-5h', 'unified-7d', 'requests', 'tokens'). When the provider sent fresh data for it, that data wins over Routerly's estimate. */
  providerWindow?: string;
  /** With `providerWindow` only: stop at this percentage (1-100) of `value`. Absent = 100. */
  providerMaxPercent?: number;
  /** Where the value comes from (URL or document); set on limits declared by the provider catalog. */
  reference?: string;
}

/** @deprecated Use Limit[] instead */
export interface BudgetThresholds {
  daily?: number;
  weekly?: number;
  monthly?: number;
}

/** Every capability a model can declare, in display order. `decision` is forced by a decision provider (TypeSafe) and declarable on a chat model. */
export const CAPABILITY_KEYS = ['tools', 'thinking', 'vision', 'json', 'embedding', 'streaming', 'audio', 'reasoningEffort', 'verbosity', 'decision'] as const;
export type CapabilityKey = typeof CAPABILITY_KEYS[number];

/**
 * Capabilities a model declares. An absent flag means unknown and is treated as compatible;
 * only an explicit `false` excludes the model from a request that needs the capability.
 */
export interface ModelCapabilities {
  /** Tool/function calling. Replaces the legacy `functionCalling`. */
  tools?: boolean;
  /** @deprecated Legacy name of `tools`; accepted on input and normalized by {@link normalizeCapabilities}. */
  functionCalling?: boolean;
  /** Whether the model supports extended thinking (e.g. claude-3-7-sonnet, claude-opus-4) */
  thinking?: boolean;
  /** Default reasoning level when the request sets none (ROUT-1044). Set by hand only; checked against `detectedDefaults`. */
  thinkingLevel?: ThinkingLevel;
  /** Whether the model supports image/vision inputs */
  vision?: boolean;
  /** Whether the model supports JSON-mode output (response_format: json_object) */
  json?: boolean;
  /** Whether the model is an embedding model */
  embedding?: boolean;
  /** Whether the model supports streamed (SSE) responses */
  streaming?: boolean;
  /** Whether the model accepts audio input */
  audio?: boolean;
  /** Whether the model accepts a reasoning effort setting (call configuration). Absent = the built-in default of `callSettingSupport` applies. */
  reasoningEffort?: boolean;
  /** Whether the model accepts a verbosity setting (call configuration). Absent = the built-in default applies. */
  verbosity?: boolean;
  /** Decision model: answers predefined questions, cannot serve chat. Forced by a decision provider (TypeSafe); on a chat model stored only when `true` (`false` = absent = chat). */
  decision?: boolean;
}

/** True for a decision model (answers predefined questions, cannot serve chat). The one place that reads the flag. */
export const isDecisionModel = (m: { capabilities?: ModelCapabilities | null | undefined } | undefined): boolean => m?.capabilities?.decision === true;

/**
 * True for an embedding model as routing treats it: the flag, or an embedding id with no declared flag (ROUT-1106;
 * create and the startup migration store the flag, this covers a hand-edited file). `embedding: false` always wins.
 */
export const isEmbeddingModel = (m: { id?: string; upstreamModelId?: string; capabilities?: ModelCapabilities | null | undefined } | undefined): boolean => {
  const id = m?.upstreamModelId || m?.id;
  return !!m && (id === undefined ? m.capabilities?.embedding === true : modelKind({ id, capabilities: m.capabilities }) === 'embedding');
};

/** True when the model has a tracked price (absent `cost` = not tracked, `0` = free). The one place that reads it. */
export const hasPrice = (m: { cost?: TokenCost | null | undefined }): m is { cost: TokenCost } => m.cost != null;

/** Maps the legacy `functionCalling` flag to `tools` (`tools` wins when both are present). */
export function normalizeCapabilities(caps: ModelCapabilities): ModelCapabilities;
export function normalizeCapabilities(caps: ModelCapabilities | null | undefined): ModelCapabilities | undefined;
export function normalizeCapabilities(caps: ModelCapabilities | null | undefined): ModelCapabilities | undefined {
  if (caps == null) return undefined;
  if (caps.functionCalling === undefined) return caps;
  const { functionCalling, ...rest } = caps;
  return { ...rest, tools: rest.tools ?? functionCalling };
}

export interface ModelConfig {
  id: string;
  name: string;
  provider: Provider;
  endpoint?: string | undefined;
  /** Provider API key (stored in plaintext; file permissions protect it) */
  apiKey?: string | undefined;
  /** cf_clearance cookie value for Cloudflare bypass (openai-web only) */
  cfClearance?: string | undefined;
  // AWS Bedrock
  awsAccessKeyId?: string | undefined;
  awsSecretAccessKey?: string | undefined;
  awsRegion?: string | undefined;
  awsSessionToken?: string | undefined;
  // Azure OpenAI
  azureResourceName?: string | undefined;
  azureDeploymentId?: string | undefined;
  /** Azure OpenAI API version (default '2024-02-01') */
  azureApiVersion?: string | undefined;
  // Google Vertex AI
  vertexProjectId?: string | undefined;
  /** Vertex AI location, e.g. 'us-central1' */
  vertexLocation?: string | undefined;
  /** JSON string of service account key */
  vertexServiceAccountKey?: string | undefined;
  /**
   * The exact model identifier sent to the upstream provider API.
   * Used by the custom adapter to decouple the Routerly ID from the upstream model name.
   * If absent, the adapter falls back to stripping the provider prefix from `id`.
   */
  upstreamModelId?: string;
  /** Absent = price not tracked (ROUT-547): calls are not priced and not counted in cost limits. `0` means free. */
  cost?: TokenCost;
  /** Maximum context window size in tokens */
  contextWindow?: number;
  /** Global usage limits for this model */
  limits?: Limit[];
  /** @deprecated use limits instead */
  globalThresholds?: BudgetThresholds | undefined;
  /** Optional capability flags for special features */
  capabilities?: ModelCapabilities;
  /** Last conformance suite run (see ModelInstance.conformance). */
  conformance?: ConformanceResult;
  /** Request timeout in milliseconds (default: 60000) */
  timeout?: number;
  /** Fields manually overridden by user; these won't auto-sync from catalog */
  fieldOverrides?: Partial<Record<CatalogField, boolean>>;
  /** Last known catalog values for catalog-trackable fields; used to show defaults in UI */
  catalogDefaults?: CatalogDefaults;
  /** See ModelInstance.detectedDefaults: the runtime clamp in resolve.ts reads it. */
  detectedDefaults?: DetectedDefaults;
  /** The instance's own privacy override (round-trips through the model edit forms). */
  privacy?: PrivacyMetadata;
  /** Per property: instance claim if present, else the connection's. Read-only, set by resolveEffectiveModel, never accepted on input. */
  effectivePrivacy?: PrivacyMetadata;
  /** Absent = enabled. A disabled model is never routed to. */
  enabled?: boolean;
  /** Created by catalog sync. Absent = created by hand. */
  source?: 'catalog';
  /** Catalog-added and the operator has not acted on it yet (implies disabled). */
  isNew?: boolean;
  /** Set and cleared by catalog sync, only when `source === 'catalog'`. */
  unavailable?: ModelUnavailable;
  unavailableBy?: 'test';
  /** The model's connection no longer exists (GET /api/models only): it cannot route; remove it. */
  orphan?: true;
}

/** Effective model computed from ModelInstance + ProviderConnection. Carries connectionId so resilience keys can target the real connection. */
export type EffectiveModel = ModelConfig & {
  connectionId: string;
  /** False when the model's connection is disabled. Read-only, set by resolveEffectiveModel, never stored nor accepted on input. */
  connectionEnabled?: boolean;
  /** Label of the connection, set only for OAuth connections (read-only, derived): a 401 names it (ROUT-935). Never stored. */
  connectionLabel?: string;
  /** Set to `false` only when the connection turned the quota header source off: unified headers then never set a pause (ROUT-1199). Read-only, derived, never stored. */
  quotaHeader?: false;
};

/**
 * The three-way distinction an entity's `kind` picks between. A plain
 * `'router'` routes to models (today's behaviour, and the implicit default
 * when `kind` is absent — every router stored before this field existed).
 * An `'orchestrator'` routes to other routers instead of models (RTR-02).
 * `'passthrough'` carries no `candidates`, but always carries exactly one
 * `models[]` entry with `modelId === PASSTHROUGH_MODEL_ID` (the pinned
 * pass-through entry), plus zero or more real target models alongside it.
 */
export type RouterKind = 'router' | 'orchestrator' | 'passthrough';

/**
 * Reserved `RouterModelRef.modelId` value representing "forward the call
 * unmodified" on a passthrough-kind router. Not a real model id — real model
 * ids are always `provider/modelId`-shaped, so this bare double-underscore
 * token can never collide with one. Stored inline in `RouterConfig.models[]`
 * like any other `RouterModelRef`; `prompt` is never set/read for it.
 * `toRouterResponse` passes `models` through unchanged, so no read-path
 * handling is needed here — see `packages/service/src/modules/api/api.ts`'s
 * `toRouterResponse`.
 */
export const PASSTHROUGH_MODEL_ID = '__passthrough__';

/**
 * One candidate Router an Orchestrator may forward to. Points at a Router id
 * instead of a model id — an Orchestrator's candidate pool is other Routers,
 * not models. Priority comes from position in `OrchestratorConfig.candidates[]`
 * (index 0 = highest priority) — no numeric field on this type.
 */
export interface OrchestratorCandidateRef {
  routerId: string;
  /** Per-candidate usage limit overrides, scored the same way as a model's `limits`. */
  limits?: Limit[];
}

export interface RouterModelRef {
  modelId: string;
  prompt?: string;
  /**
   * Legacy flag: persisted and kept by PUT /api/routers/:id, but not consumed by the
   * routing engine, and nothing writes it any more (the MCP `toggle_model` tool that
   * flipped it was removed in ROUT-1235; a model leaves the router through `models`).
   */
  enabled?: boolean;
  /** How these limits interact with the global model limits */
  limitsMode?: LimitsMode;
  /** Per-router usage limit overrides (take priority over global) */
  limits?: Limit[];
  /** @deprecated use limits instead */
  thresholds?: BudgetThresholds;
}

export const ROUTING_POLICY_TYPES = ['context', 'cheapest', 'health', 'performance', 'llm', 'capability', 'rate-limit', 'fairness', 'budget-remaining', 'window-pacing', 'semantic-intent', 'model-preference', 'quota-first', 'quota-reserve', 'decision', 'inertia', 'quota-throttle'] as const;
export type RoutingPolicyType = typeof ROUTING_POLICY_TYPES[number];

/**
 * Policy types that score a candidate router as a whole. Every other type picks among a pool of models,
 * which an orchestrator does not have: the service refuses them and the dashboard does not offer them.
 */
export const ORCHESTRATOR_POLICY_TYPES = ['health', 'rate-limit', 'fairness', 'performance', 'budget-remaining'] as const satisfies readonly RoutingPolicyType[];

/**
 * Whether a routing profile can be bound to a router of this kind. A routing profile chooses among models;
 * an orchestrator orders candidate routers with its own policies and ranking only, so it has none (ROUT-937).
 */
export const supportsRoutingProfile = (kind: RouterKind | undefined): boolean => kind !== 'orchestrator';

/** Share of a quota window, in percent, kept for priority routers by the `quota-reserve` policy when its config sets none. */
export const QUOTA_RESERVE_DEFAULT_PERCENT = 20;

/** Config of the `quota-reserve` routing policy (ROUT-573). */
export interface QuotaReserveConfig {
  /** Integer 0-100. Below this remaining share of a quota window, routers without `quotaPriority` leave the quota-based model for a pay-per-use one. Absent = 20. */
  reservePercent?: number;
}

export interface RoutingPolicy {
  type: RoutingPolicyType;
  /** Whether this policy should be checked when routing */
  enabled: boolean;
  /** Optional policy-specific settings */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- policy-specific settings, shape depends on policy type
  config?: any;
}

/**
 * Registered selectors. A selector receives only the scores computed by the policies and picks
 * among the remaining candidates; it never reads cost, latency, history, counters or other data -
 * whatever must influence the choice is expressed by a policy.
 */
export const SELECTOR_TYPES = ['argmax', 'weighted-random'] as const;
export type SelectorType = typeof SELECTOR_TYPES[number];

/** Registered ranking algorithms. Order = display order. */
export const RANKING_ALGORITHMS = ['default', 'decision-model'] as const;
export type RankingAlgorithmId = typeof RANKING_ALGORITHMS[number];
export const DEFAULT_RANKING_ALGORITHM: RankingAlgorithmId = 'default';

/**
 * Settings of the 'decision-model' ranking algorithm (ROUT-299): the decision model that arbitrates between the
 * policy results, the reserves tried in order when it fails or is too slow, and the budget of the whole decision.
 * Stored next to `rankingAlgorithm`; ignored when another algorithm is selected.
 */
export interface RankingDecisionConfig {
  model: string;
  fallbackModelIds?: string[] | undefined;
  timeoutMs?: number | undefined;
  /** Mean confidence (0..1) below which the answer is "too uncertain" and the default algorithm ranks. Absent = RANKING_DECISION_MIN_CONFIDENCE. */
  minConfidence?: number | undefined;
}

/**
 * Default of `rankingDecision.minConfidence`, the mean confidence over the pair questions. Calibrated on jev-latest
 * (24/11/2026): 0.69-0.97 when the policies tell the candidates apart, 0.10-0.26 when the candidates are identical.
 */
export const RANKING_DECISION_MIN_CONFIDENCE = 0.5;

/**
 * How the `decision` routing policy judges. 'models' scores every candidate of the router (ROUT-894). 'intents' asks
 * which category the request belongs to and keeps only the candidates of that category (ROUT-895).
 */
export const DECISION_POLICY_MODES = ['models', 'intents'] as const;
export type DecisionPolicyMode = typeof DECISION_POLICY_MODES[number];

/**
 * Settings of the `decision` routing policy (ROUT-894). `mode` has no default: nothing runs unless chosen.
 * `intents` (mode 'intents') has the same shape as the `semantic-intent` policy's intents: the operator reuses the same concept.
 */
export interface DecisionPolicyConfig extends RankingDecisionConfig {
  mode: DecisionPolicyMode;
  intents?: Record<string, IntentDefinition> | undefined;
}

/**
 * Default of the `decision` policy `minConfidence`. Mode 'models': the confidence of the best candidate's score, a
 * different quantity from the ranking one (a mean over pair questions). Measured on jev-latest (25/11/2026): clear
 * requests 0.90-0.99, ambiguous ones 0.10-0.17. Mode 'intents': the confidence of the chosen category; measured on
 * jev-latest (27/11/2026): clear requests >= 0.76, ambiguous ones <= 0.48.
 */
export const DECISION_POLICY_MIN_CONFIDENCE = 0.6;

export type FallbackStrategyType = 'next-best' | 'retry-after-cooldown' | 'abort';

/**
 * The three independent kinds of reusable router preset. A router picks a
 * profile or goes custom for each kind separately: routing, optimizers and
 * security are unrelated concerns and share nothing but the envelope.
 */
export type ProfileKind = 'routing' | 'optimizer' | 'security';

/** Fields every profile carries regardless of kind. */
export interface ProfileBase {
  id: string;
  version: number;
  label: string;
  /** Built-ins ship with Routerly: immutable, not deletable, clone to customize. */
  builtin: boolean;
  /** For user overlays: the built-in preset id this profile was cloned from. */
  baseId?: string;
}

/**
 * Call configuration (ROUT-306): how a model is called (reasoning effort,
 * output token cap, verbosity), chosen by request complexity. Opt-in: absent
 * or `enabled: false` leaves the upstream payload untouched.
 */
export const CALL_SETTINGS = ['effort', 'maxOutputTokens', 'verbosity'] as const
export type CallSettingId = typeof CALL_SETTINGS[number]
export const CALL_TIERS = ['low', 'medium', 'high'] as const
export type CallTier = typeof CALL_TIERS[number]
export type CallLevel = 'low' | 'medium' | 'high'            // effort and verbosity values
export type CallClientPolicy = 'keep' | 'override'
export const CALL_MAX_OUTPUT_TOKENS_MIN = 16
export const CALL_MAX_OUTPUT_TOKENS_MAX = 1_000_000
export const CALL_DEFAULT_THRESHOLDS = { mediumFromTokens: 2000, highFromTokens: 16000 } as const

export interface CallSettings {
  effort?: CallLevel
  maxOutputTokens?: number            // integer 16..1_000_000
  verbosity?: CallLevel
}
/**
 * Call-configuration policies (ROUT-841): the tier (low/medium/high) is decided by an ordered list of
 * policies, combined like the routing policies (positional weight, weighted mean, abstention).
 * `tokens` is the mechanical base (thresholds in `CallConfig.thresholds`), `llm` asks a small chat model,
 * `decision` asks a decision model (`capabilities.decision`).
 */
export const CALL_POLICY_TYPES = ['tokens', 'llm', 'decision'] as const
export type CallPolicyType = typeof CALL_POLICY_TYPES[number]
export const CALL_POLICY_DEFAULT_TIMEOUT_MS = 8000
/**
 * How a model policy (`llm`, `decision`) contributes: `tier` (default) picks the tier and the tier's columns
 * are used; `values` also proposes effort, output cap and verbosity inside the range of the columns.
 */
export const CALL_POLICY_MODES = ['tier', 'values'] as const
export type CallPolicyMode = typeof CALL_POLICY_MODES[number]
/** Policy types that ask a model and may run in `values` mode. */
export const CALL_MODEL_POLICY_TYPES: readonly CallPolicyType[] = ['llm', 'decision']
export interface CallPolicy {
  type: CallPolicyType
  enabled: boolean
  /** `llm` and `decision`: the model to ask, how long to wait for it (a late answer is ignored) and the mode. */
  config?: { model?: string; /** Reserve models, tried in order when the main one fails or is too slow (same name as the llm routing policy). */ fallbackModelIds?: string[]; timeoutMs?: number; mode?: CallPolicyMode }
}
/**
 * Absent `policies` = no policy: none is on by default, the operator turns them on (ROUT-306). A stored
 * configuration that was on without `policies` is migrated to `tokens` on (what ran before) at startup.
 */
export function effectiveCallPolicies(cfg: { policies?: CallPolicy[] | undefined }): CallPolicy[] {
  return cfg.policies ?? []
}
/**
 * Why a call configuration changes nothing: `off` (disabled) or `no_policy` (enabled, no policy turned on).
 * `null` = at least one policy decides. Single source for the service, the dashboard preview, the CLI and MCP.
 */
export type CallConfigInactiveReason = 'off' | 'no_policy'
export function callConfigInactiveReason(cfg: { enabled: boolean; policies?: CallPolicy[] | undefined } | undefined): CallConfigInactiveReason | null {
  if (!cfg?.enabled) return 'off'
  return effectiveCallPolicies(cfg).some(p => p.enabled) ? null : 'no_policy'
}
/** Positional weight, as in routing: the first enabled policy weighs N, the last 1. */
export function callPolicyWeights(policies: CallPolicy[]): { policy: CallPolicy; weight: number }[] {
  const enabled = policies.filter(p => p.enabled)
  return enabled.map((policy, i) => ({ policy, weight: enabled.length - i }))
}

export interface CallConfig {
  enabled: boolean
  /** Ordered, one per type. First = most relevant. Absent = no policy on. */
  policies?: CallPolicy[]
  clientValues?: Partial<Record<CallSettingId, CallClientPolicy>>   // missing = 'keep'
  tiers: Partial<Record<CallTier, CallSettings>>
  /** Input thresholds default to 2000 / 16000; output thresholds (tokens the client asks for) are unused when absent. */
  thresholds?: { mediumFromTokens?: number; highFromTokens?: number; mediumFromOutputTokens?: number; highFromOutputTokens?: number }
  /**
   * Fixed effort per task (ROUT-1132): the effort decided on a task's first round is reused on its tool-loop
   * continuations; the output cap and verbosity still follow each round. Absent or false = off.
   */
  fixedEffortPerTask?: boolean
}
/**
 * Why a round ran with the effort it did under `fixedEffortPerTask` (ROUT-1132): `first_round` opened the task and
 * remembers its effort; `remembered` reused the task's; `changed` decided again because the configuration no longer
 * admits the remembered value; `not_remembered` decided normally (no memory: expired, lost, or no turn anchor).
 */
export type CallEffortReason = 'first_round' | 'remembered' | 'changed' | 'not_remembered'
/** `tools_unsupported`: the model takes no reasoning effort in a request with tools, so the effort is not sent (ROUT-1127). */
export type CallSkipReason = 'client_kept' | 'unsupported' | 'invalid' | 'tools_unsupported'
export interface CallSettingSkip { setting: CallSettingId; reason: CallSkipReason }
export interface AppliedCallConfig {
  tier: CallTier
  source: 'router' | 'profile'
  applied: CallSettings               // what reached the provider
  skipped?: CallSettingSkip[]
  /** A policy in `values` mode contributed: the settings are the policies' combination, not the tier's column (ROUT-841). */
  valuesCombined?: true
  /** Present only with `fixedEffortPerTask` on: where the round's effort came from (ROUT-1132). */
  effortReason?: CallEffortReason
}

// ── Validation (one source for service, CLI and dashboard) ──

export type CallConfigIssueCode = 'invalid_max_output_tokens' | 'invalid_thresholds' | 'duplicate_policy' | 'policy_model_required' | 'invalid_policy_timeout' | 'invalid_policy_mode' | 'invalid_policy_fallback'
export interface CallConfigIssue { code: CallConfigIssueCode; path: string; message: string }

export function effectiveCallThresholds(cfg: { thresholds?: CallConfig['thresholds'] | undefined }): { mediumFromTokens: number; highFromTokens: number } {
  return {
    mediumFromTokens: cfg.thresholds?.mediumFromTokens ?? CALL_DEFAULT_THRESHOLDS.mediumFromTokens,
    highFromTokens: cfg.thresholds?.highFromTokens ?? CALL_DEFAULT_THRESHOLDS.highFromTokens,
  }
}

/** Business rules of a call configuration beyond the field types. Empty list = valid. */
export function validateCallConfig(cfg: CallConfig | undefined): CallConfigIssue[] {
  if (!cfg) return []
  const issues: CallConfigIssue[] = []
  for (const tier of CALL_TIERS) {
    const m = cfg.tiers?.[tier]?.maxOutputTokens
    if (m !== undefined && (!Number.isInteger(m) || m < CALL_MAX_OUTPUT_TOKENS_MIN || m > CALL_MAX_OUTPUT_TOKENS_MAX)) {
      issues.push({ code: 'invalid_max_output_tokens', path: `tiers.${tier}.maxOutputTokens`, message: `maxOutputTokens must be an integer between ${CALL_MAX_OUTPUT_TOKENS_MIN} and ${CALL_MAX_OUTPUT_TOKENS_MAX}` })
    }
  }
  const seen = new Set<string>()
  ;(cfg.policies ?? []).forEach((p, i) => {
    if (seen.has(p.type)) issues.push({ code: 'duplicate_policy', path: `policies.${i}.type`, message: `policy "${p.type}" appears more than once` })
    seen.add(p.type)
    if (p.type !== 'tokens' && p.enabled && !p.config?.model) issues.push({ code: 'policy_model_required', path: `policies.${i}.config.model`, message: `policy "${p.type}" needs a model` })
    const t = p.config?.timeoutMs
    if (t !== undefined && (!Number.isInteger(t) || t < 500 || t > 60_000)) issues.push({ code: 'invalid_policy_timeout', path: `policies.${i}.config.timeoutMs`, message: 'timeoutMs must be an integer between 500 and 60000' })
    const fb = p.config?.fallbackModelIds
    if (fb !== undefined && (!CALL_MODEL_POLICY_TYPES.includes(p.type) || fb.some(m => typeof m !== 'string' || m === '') || new Set([...(p.config?.model ? [p.config.model] : []), ...fb]).size !== fb.length + (p.config?.model ? 1 : 0))) {
      issues.push({ code: 'invalid_policy_fallback', path: `policies.${i}.config.fallbackModelIds`, message: 'fallbackModelIds must be non-empty model ids, without duplicates and different from the main model' })
    }
    const mode = p.config?.mode
    if (mode !== undefined && (!(CALL_POLICY_MODES as readonly string[]).includes(mode) || !CALL_MODEL_POLICY_TYPES.includes(p.type))) {
      issues.push({ code: 'invalid_policy_mode', path: `policies.${i}.config.mode`, message: `mode must be one of ${CALL_POLICY_MODES.join(', ')} and is allowed only on ${CALL_MODEL_POLICY_TYPES.join(', ')}` })
    }
  })
  const { mediumFromTokens, highFromTokens } = effectiveCallThresholds(cfg)
  if (!Number.isInteger(mediumFromTokens) || !Number.isInteger(highFromTokens) || mediumFromTokens < 1 || highFromTokens < 1 || mediumFromTokens >= highFromTokens) {
    issues.push({ code: 'invalid_thresholds', path: 'thresholds', message: `mediumFromTokens (${mediumFromTokens}) must be lower than highFromTokens (${highFromTokens})` })
  }
  const { mediumFromOutputTokens: mo, highFromOutputTokens: ho } = cfg.thresholds ?? {}
  for (const [key, v] of [['mediumFromOutputTokens', mo], ['highFromOutputTokens', ho]] as const) {
    if (v !== undefined && (!Number.isInteger(v) || v < 1)) issues.push({ code: 'invalid_thresholds', path: `thresholds.${key}`, message: `${key} must be a positive integer` })
  }
  if (mo !== undefined && ho !== undefined && mo >= ho) {
    issues.push({ code: 'invalid_thresholds', path: 'thresholds.highFromOutputTokens', message: `mediumFromOutputTokens (${mo}) must be lower than highFromOutputTokens (${ho})` })
  }
  return issues
}

/**
 * Simple form of the per-setting values (ROUT-865): the operator no longer fills a column per level; each setting is
 * applied or not, and the level is whatever the policies decide. Stored as the same `tiers` as always.
 * effort/verbosity on: low->low, medium->medium, high->high. Output cap on: low->min, high->max, medium->their mean.
 */
export interface CallSimple {
  effort: boolean
  verbosity: boolean
  maxOutputTokens: { min: number; max: number } | null
}
export function callSettingsFromSimple(simple: CallSimple): CallConfig['tiers'] {
  const tiers: CallConfig['tiers'] = {}
  for (const tier of CALL_TIERS) {
    const s: CallSettings = {}
    if (simple.effort) s.effort = tier
    if (simple.verbosity) s.verbosity = tier
    const cap = simple.maxOutputTokens
    if (cap) s.maxOutputTokens = tier === 'low' ? cap.min : tier === 'high' ? cap.max : Math.round((cap.min + cap.max) / 2)
    if (Object.keys(s).length > 0) tiers[tier] = s
  }
  return tiers
}
/** The simple form a stored `tiers` was generated from, or `custom` when it has per-level values the simple form cannot say. */
export function simpleFromCallSettings(tiers: CallConfig['tiers'] | undefined): CallSimple | 'custom' {
  const get = (t: CallTier): CallSettings => tiers?.[t] ?? {}
  const level = (key: 'effort' | 'verbosity'): boolean | 'custom' => {
    const v = CALL_TIERS.map(t => get(t)[key])
    if (v.every(x => x === undefined)) return false
    return CALL_TIERS.every((t, i) => v[i] === t) ? true : 'custom'
  }
  const effort = level('effort')
  const verbosity = level('verbosity')
  const [lo, mid, hi] = CALL_TIERS.map(t => get(t).maxOutputTokens)
  let cap: CallSimple['maxOutputTokens'] | 'custom' = null
  if (lo !== undefined || mid !== undefined || hi !== undefined) {
    cap = lo !== undefined && hi !== undefined && lo <= hi && mid === Math.round((lo + hi) / 2) ? { min: lo, max: hi } : 'custom'
  }
  if (effort === 'custom' || verbosity === 'custom' || cap === 'custom') return 'custom'
  return { effort, verbosity, maxOutputTokens: cap }
}
/** Readable list of what in a stored config is set per level and not reproducible by the simple form (empty = simple). */
export function customCallSettings(tiers: CallConfig['tiers'] | undefined): CallSettingId[] {
  if (simpleFromCallSettings(tiers) !== 'custom') return []
  return CALL_SETTINGS.filter(setting => simpleFromCallSettings({ low: pick(tiers, 'low', setting), medium: pick(tiers, 'medium', setting), high: pick(tiers, 'high', setting) }) === 'custom')
}
function pick(tiers: CallConfig['tiers'] | undefined, tier: CallTier, setting: CallSettingId): CallSettings {
  const v = tiers?.[tier]?.[setting]
  return v === undefined ? {} : { [setting]: v }
}

/** Output tokens the client asked for (`max_tokens`, `max_completion_tokens`, Responses `max_output_tokens`), or undefined. */
export function requestedOutputTokens(request: unknown): number | undefined {
  const b = (request ?? {}) as Record<string, unknown>
  for (const key of ['max_tokens', 'max_completion_tokens', 'max_output_tokens']) {
    const v = b[key]
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v
  }
  return undefined
}

/**
 * Complexity tier of a request: high from `highFromTokens`; medium from `mediumFromTokens` or when tools are present; low otherwise.
 * When output thresholds are set and the client asked for an output cap, the higher of the input and output tiers wins.
 * One source for service, CLI and dashboard preview.
 */
export function callTierFor(estimatedInputTokens: number, hasTools: boolean, cfg: { thresholds?: CallConfig['thresholds'] | undefined }, requestedOutput?: number): CallTier {
  const { mediumFromTokens, highFromTokens } = effectiveCallThresholds(cfg)
  const input: CallTier = estimatedInputTokens >= highFromTokens ? 'high' : estimatedInputTokens >= mediumFromTokens || hasTools ? 'medium' : 'low'
  const { mediumFromOutputTokens: mo, highFromOutputTokens: ho } = cfg.thresholds ?? {}
  if (requestedOutput === undefined || (mo === undefined && ho === undefined)) return input
  const output: CallTier = ho !== undefined && requestedOutput >= ho ? 'high' : mo !== undefined && requestedOutput >= mo ? 'medium' : 'low'
  return CALL_TIERS[Math.max(CALL_TIERS.indexOf(input), CALL_TIERS.indexOf(output))]!
}

/**
 * Non-blocking advice on a configuration that is valid but probably not what the operator meant.
 * `values_nothing_to_propose` / `values_single_cap` concern a model policy in `values` mode (`policy`).
 */
export type CallConfigWarning =
  | { code: 'low_tier_high_effort' | 'tier_inverted'; setting: CallSettingId; lower: CallTier; higher: CallTier }
  | { code: 'values_nothing_to_propose'; policy: CallPolicyType }
  | { code: 'values_single_cap'; policy: CallPolicyType; value: number }
  | { code: 'no_policy_enabled' }

const LEVEL_RANK: Record<CallLevel, number> = { low: 1, medium: 2, high: 3 }
function settingRank(s: CallSettings | undefined, key: CallSettingId): number | undefined {
  const v = s?.[key]
  return v === undefined ? undefined : typeof v === 'number' ? v : LEVEL_RANK[v]
}

/** A lower tier asking for more than a higher tier (e.g. low effort=high, medium effort=low). Empty list = coherent. */
export function callConfigWarnings(cfg: CallConfig | undefined): CallConfigWarning[] {
  if (!cfg) return []
  const out: CallConfigWarning[] = []
  if (callConfigInactiveReason(cfg) === 'no_policy') out.push({ code: 'no_policy_enabled' })
  if (cfg.tiers?.low?.effort === 'high') out.push({ code: 'low_tier_high_effort', setting: 'effort', lower: 'low', higher: 'high' })
  for (const setting of CALL_SETTINGS) {
    // Compare each tier with the next one that sets the same setting (a gap, e.g. no medium, is skipped).
    const set = CALL_TIERS.filter(tier => settingRank(cfg.tiers?.[tier], setting) !== undefined)
    for (let i = 0; i < set.length - 1; i++) {
      const lower = set[i]!
      const higher = set[i + 1]!
      if (settingRank(cfg.tiers?.[lower], setting)! > settingRank(cfg.tiers?.[higher], setting)!) out.push({ code: 'tier_inverted', setting, lower, higher })
    }
  }
  const ranges = callValueRanges(cfg)
  for (const p of cfg.policies ?? []) {
    if (!p.enabled || p.config?.mode !== 'values') continue
    if (Object.keys(ranges).length === 0) out.push({ code: 'values_nothing_to_propose', policy: p.type })
    else if (ranges.maxOutputTokens && ranges.maxOutputTokens[0] === ranges.maxOutputTokens[1]) out.push({ code: 'values_single_cap', policy: p.type, value: ranges.maxOutputTokens[0] })
  }
  return out
}

/** Effort/verbosity as a number (low=1, medium=2, high=3) and back. */
export const CALL_LEVEL_RANK: Readonly<Record<CallLevel, number>> = LEVEL_RANK
export function callLevelOf(rank: number): CallLevel {
  return (['low', 'medium', 'high'] as const)[Math.min(3, Math.max(1, rank)) - 1]!
}

/**
 * Range of each setting the operator manages: [min, max] of the values filled in the tier columns
 * (levels as ranks 1..3). A setting no column fills is not managed and absent from the result.
 */
export type CallValueRanges = Partial<Record<CallSettingId, [number, number]>>
export function callValueRanges(cfg: Pick<CallConfig, 'tiers'> | undefined): CallValueRanges {
  const out: CallValueRanges = {}
  for (const setting of CALL_SETTINGS) {
    const v = CALL_TIERS.map(t => settingRank(cfg?.tiers?.[t], setting)).filter((x): x is number => x !== undefined)
    if (v.length > 0) out[setting] = [Math.min(...v), Math.max(...v)]
  }
  return out
}

export type CallValueAdjust = 'clamped' | 'rejected' | 'not_managed'
/**
 * Validates one value a model proposed for `setting`: integers (also as digit strings) for the cap, known levels for
 * effort/verbosity. Out of range = brought inside (`clamped`); unusable = `rejected`; setting not managed = `not_managed`.
 */
export function normalizeProposedValue(setting: CallSettingId, raw: unknown, ranges: CallValueRanges): { value?: number | CallLevel; adjusted?: CallValueAdjust } {
  const range = ranges[setting]
  if (!range) return { adjusted: 'not_managed' }
  let n: number
  if (setting === 'maxOutputTokens') {
    n = typeof raw === 'string' && /^\s*-?\d+\s*$/.test(raw) ? Number(raw) : typeof raw === 'number' ? raw : NaN
    if (!Number.isInteger(n) || n < 1) return { adjusted: 'rejected' }
  } else {
    const level = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
    if (!(level in LEVEL_RANK)) return { adjusted: 'rejected' }
    n = LEVEL_RANK[level as CallLevel]
  }
  const clamped = Math.min(range[1], Math.max(range[0], n))
  const value = setting === 'maxOutputTokens' ? clamped : callLevelOf(clamped)
  return clamped === n ? { value } : { value, adjusted: 'clamped' }
}

/**
 * Combines the values of the policies that answered, setting by setting, with their positional weight (ROUT-841):
 * levels as weighted mean of ranks rounded half up (on a tie quality wins), the cap as weighted mean rounded to an
 * integer; both brought inside the operator's range. A setting nobody contributes stays unset.
 */
export function combineCallValues(contributions: { weight: number; values: CallSettings }[], ranges: CallValueRanges): CallSettings {
  const out: Record<string, number | CallLevel> = {}
  for (const setting of CALL_SETTINGS) {
    const range = ranges[setting]
    if (!range) continue
    let sum = 0
    let weights = 0
    for (const c of contributions) {
      const r = settingRank(c.values, setting)
      if (r === undefined || c.weight <= 0) continue
      sum += r * c.weight
      weights += c.weight
    }
    if (weights === 0) continue
    const mean = Math.min(range[1], Math.max(range[0], Math.floor(sum / weights + 0.5 + 1e-9)))
    out[setting] = setting === 'maxOutputTokens' ? mean : callLevelOf(mean)
  }
  return out as CallSettings
}

// ── Per-model support ──

type SupportModel = Pick<ModelConfig, 'id' | 'provider' | 'upstreamModelId' | 'capabilities'>

/** Upstream model name, same derivation the verbatim forwarders use for the `model` field. */
function upstreamName(model: SupportModel): string {
  const raw = model.upstreamModelId ?? model.id
  const prefix = `${model.id.split('/')[0]}/`
  return (raw.startsWith(prefix) ? raw.slice(prefix.length) : raw) || model.id
}

// Anthropic models documented to accept `output_config.effort`
// (https://platform.claude.com/docs/en/build-with-claude/effort, 2026-11-04).
const ANTHROPIC_EFFORT_MODEL =
  /^(claude-(fable-5(-1)?|mythos-5(-1)?|mythos-preview|opus-5(-5)?|sonnet-5(-5)?|haiku-5-5|opus-4-[678]|sonnet-4-6)(-\d{8})?|claude-opus-4-5-20251101)$/
const OPENAI_FAMILIES = new Set(['openai', 'azure-openai', 'openai-oauth'])
// Adapters that honour the canonical `max_tokens`. Web providers and the Codex backend
// (`openai-oauth`, undocumented) are left out; anything unlisted is unsupported.
const MAX_TOKENS_PROVIDERS = new Set([
  'openai', 'azure-openai', 'anthropic', 'anthropic-oauth', 'gemini', 'vertex', 'bedrock', 'ollama', 'ollama-cloud', 'custom', 'omniroute',
  'mistral', 'cohere', 'xai', 'deepseek', 'groq', 'together', 'perplexity', 'zerogpu', 'deepinfra', 'minimax',
])

/** Built-in knowledge of what the provider API accepts; used when the model does not declare it. */
export function defaultCallSettingSupport(setting: CallSettingId, model: SupportModel): boolean {
  const name = upstreamName(model)
  switch (setting) {
    case 'effort':
      if (model.provider === 'anthropic' || model.provider === 'anthropic-oauth') return ANTHROPIC_EFFORT_MODEL.test(name)
      return OPENAI_FAMILIES.has(model.provider) && isReasoningModel(name) && !/^o1-(mini|preview)/.test(name) && !/-chat/.test(name)
    case 'verbosity':
      return OPENAI_FAMILIES.has(model.provider) && supportsVerbosity(name)
    case 'maxOutputTokens':
      return MAX_TOKENS_PROVIDERS.has(model.provider)
    default:
      return false
  }
}

/**
 * Whether a model receives a call setting, and where the answer comes from: the model's
 * declared capability wins; otherwise the built-in default. maxOutputTokens is a property
 * of the provider adapter, not of the model, so it is never declared per model.
 */
export function callSettingSupport(setting: CallSettingId, model: SupportModel): { supported: boolean; source: 'declared' | 'default' } {
  const declared = setting === 'effort' ? model.capabilities?.reasoningEffort : setting === 'verbosity' ? model.capabilities?.verbosity : undefined
  return declared === undefined
    ? { supported: defaultCallSettingSupport(setting, model), source: 'default' }
    : { supported: declared, source: 'declared' }
}

export interface RoutingProfile extends ProfileBase {
  kind: 'routing';
  policies: RoutingPolicy[];
  selector: SelectorType;
  fallbackStrategy: FallbackStrategyType;
  /** Call configuration (effort / max output tokens / verbosity by complexity). */
  callConfig?: CallConfig;
  /** Privacy requirements, merged (strictest) with the router's own. */
  privacyRequirements?: PrivacyRequirements;
  /** Absent means 'default'. */
  rankingAlgorithm?: RankingAlgorithmId;
  /** Settings of the 'decision-model' algorithm. */
  rankingDecision?: RankingDecisionConfig;
  /** Capture prompt/answer text of the routing and judge calls made with this profile. Off by default; never inherited. */
  traceContent?: boolean;
}

export interface OptimizerProfile extends ProfileBase {
  kind: 'optimizer';
  optimizers: OptimizerConfig;
}

/**
 * Guardrails and PII travel together: they are the two halves of what the
 * dashboard already presents as a router's Security tab, and splitting them
 * into two profile kinds would make the user pick twice for one decision.
 */
export interface SecurityProfile extends ProfileBase {
  kind: 'security';
  guardrails: GuardrailConfig;
  pii: PiiConfig;
}

export type Profile = RoutingProfile | OptimizerProfile | SecurityProfile;

/** Reference to the profile a router actually uses: enough to name it, never its content. */
export interface RouterProfileRef {
  id: string;
  label: string;
  version: number;
  builtin: boolean;
}

/**
 * What the service really applies to a router (ROUT-685): derived at read time from the same
 * resolvers the routing uses, never stored. Clients show it; they never recompute it.
 * `policiesSource` is 'profile' when a bound routing profile supplies the policies and 'router'
 * when the router's own (or the default) do. `unresolvedProfileId` is set when the router points
 * at a routing profile that no longer exists: routing then uses the default policies.
 */
/** The models and time budget the `llm` routing policy really uses (ROUT-1118), read-only. */
export interface RouterEffectiveLlmRouting {
  model: string;
  fallbackModelIds: string[];
  timeoutMs?: number;
  /** `policy` when the enabled llm policy names its own model, `router` when it inherits the router field. */
  source: 'policy' | 'router';
}

export interface RouterEffectiveRouting {
  routingProfile: RouterProfileRef | null;
  optimizerProfile: RouterProfileRef | null;
  policies: RoutingPolicy[];
  policiesSource: 'profile' | 'router';
  rankingAlgorithm: RankingAlgorithmId;
  rankingDecision?: RankingDecisionConfig;
  unresolvedProfileId?: string;
  unresolvedOptimizerProfileId?: string;
  /** Present when an enabled `llm` policy runs: the model, reserves and time budget it really uses. */
  llmRouting?: RouterEffectiveLlmRouting;
}

/**
 * Advice about a router's routing set-up (ROUT-1112): derived at read time by the service, read-only, never stored.
 * Clients show it and never recompute it. `suggestedModelIds` are chat models of another provider, outside the
 * routing chain, at most three: a suggestion only, nothing is added or switched on.
 */
export type RouterRoutingWarning =
  | {
      /** The model that routes (the first usable one of the chain) draws on the same subscription as at least one target. */
      code: 'routing_model_shares_subscription';
      source: 'llm-policy' | 'call-config';
      modelId: string;
      providerId: string;
      connectionId: string;
      targetModelIds: string[];
      suggestedModelIds: string[];
    }
  | {
      /** The routing model of the `llm` policy is on a subscription and no reserve of another connection can take over. */
      code: 'routing_model_no_reserve';
      modelId: string;
      providerId: string;
      connectionId: string;
      /** `none`: no usable reserve at all; `same_connection`: the reserves are all on the same connection. */
      reserves: 'none' | 'same_connection';
      suggestedModelIds: string[];
    }
  | {
      /** Every target of the router is on one subscription: when its quota runs out, nothing is left to serve. */
      code: 'targets_single_subscription';
      providerId: string;
      connectionId: string;
      targetModelIds: string[];
      suggestedModelIds: string[];
    }
  | {
      /**
       * `quota-throttle` is on, the router puts quota models last (`quotaLastResort`) and every quota target is on one
       * connection: there is no other quota model to move to, so the policy changes nothing. `suggestedModelIds` is always
       * empty (the fix is a router switch).
       */
      code: 'quota_throttle_no_effect';
      providerId: string;
      connectionId: string;
      targetModelIds: string[];
      suggestedModelIds: string[];
    };

/** Maps a ProfileKind to its concrete profile type. */
export type ProfileOfKind<K extends ProfileKind> = Extract<Profile, { kind: K }>;

/** One intent definition: example utterances and the models to consider for this intent. */
export interface IntentDefinition {
  /** Representative utterances used to compute the intent embedding (centroid). */
  examples: string[];
  /** Model IDs from the router's candidate pool to route to when this intent is matched. */
  candidate_models: string[];
}

/** Configuration for the `semantic-intent` routing policy. */
export interface SemanticIntentConfig {
  /** Embedding provider to use: 'openai' or 'ollama'. */
  embedding_provider: 'openai' | 'ollama';
  /** Embedding model ID (e.g. 'text-embedding-3-small', 'nomic-embed-text'). */
  embedding_model: string;
  /** Fallback embedding model IDs tried in order if the primary fails. */
  embedding_fallback_models?: string[];
  /** API endpoint for the embedding provider. Defaults to provider's default. */
  embedding_endpoint?: string;
  /** API key for the embedding provider. Required for OpenAI. */
  embedding_api_key?: string;
  /**
   * Minimum cosine similarity score for a classification to be considered `confident`.
   * Requests scoring below this threshold are classified as `unknown` (no filtering applied).
   * @default 0.60
   */
  absolute_threshold?: number;
  /**
   * Minimum margin between the top and second-best intent score to be considered `confident`.
   * If the margin is below this value, the classification is `ambiguous`.
   * @default 0.08
   */
  ambiguity_threshold?: number;
  /**
   * Name of the policy type to fall back to when the classification is `ambiguous` or `unknown`.
   * If not set, all candidates are passed through unchanged.
   */
  fallback_policy?: RoutingPolicyType;
  /** Map of intent name to its definition. */
  intents: Record<string, IntentDefinition>;
}


/** Result of classifying a request against known intents. */
export interface IntentClassification {
  /** The name of the top-ranked intent (or null when status is 'unknown'). */
  topIntent: string | null;
  /** Cosine similarity score of the top intent. */
  topScore: number;
  /** The name of the second-ranked intent (or null when fewer than 2 intents). */
  secondIntent: string | null;
  /** Cosine similarity of the second-ranked intent. */
  secondScore: number;
  /** Difference between topScore and secondScore. */
  margin: number;
  /** Classification confidence status. */
  status: 'confident' | 'ambiguous' | 'unknown';
}

/** Content guardrail rule type (#77). */
export type GuardrailRuleType = 'regex' | 'semantic' | 'topic' | 'moderation';

/** Which side of the conversation the rule applies to (#77). */
export type GuardrailTarget = 'request' | 'response' | 'both';

export interface RegexGuardConfig {
  patterns: string[];
}

export interface SemanticGuardConfig {
  /** Model ID from router's configured models — must be an embedding model. */
  embeddingModelId: string;
  /** Ordered fallback embedding model IDs, tried in order if the primary fails (not-found or call error). */
  fallbackModelIds?: string[];
  /** Example texts to block (similarity above threshold triggers). */
  examples: string[];
  /** Cosine similarity threshold 0-1, default 0.82. */
  threshold?: number;
}

export interface TopicGuardConfig {
  /** Judge model ID from router's configured models (any LLM provider). Optional only when enforcement is 'inject' (no judge call). */
  modelId?: string;
  /** Ordered fallback judge model IDs, tried in order if the primary fails. */
  fallbackModelIds?: string[];
  /** Natural language description of allowed topics. */
  allowedTopics: string;
  /** Score 0-1, default 0.5. BELOW threshold = off-topic = blocked. */
  threshold?: number;
}

export interface ModerationGuardConfig {
  /** Judge model ID from router's configured models (any LLM provider). Optional only when enforcement is 'inject' (no judge call). */
  modelId?: string;
  /** Ordered fallback judge model IDs, tried in order if the primary fails. */
  fallbackModelIds?: string[];
  /** Harm score 0-1, default 0.5. ABOVE threshold = blocked. */
  threshold?: number;
  /** Custom system prompt for the moderation judge model. Falls back to the built-in classifier prompt when omitted. */
  systemPrompt?: string;
}

export interface GuardrailRule {
  type: GuardrailRuleType;
  enabled?: boolean;
  /**
   * Where the rule's judge/scan runs: 'request', 'response', or 'both'. Required for
   * regex/semantic. For topic/moderation it may be omitted when the rule only injects
   * (inject-only, no judge). request+response are two independent flags in the UI.
   */
  target?: GuardrailTarget;
  config: RegexGuardConfig | SemanticGuardConfig | TopicGuardConfig | ModerationGuardConfig;
  /** Stop the request/response when this rule triggers. */
  block?: boolean;
  /** Record the trigger in usage (monitor) even when it does not block. */
  log?: boolean;
  /** Static message returned to the client when this rule blocks. Falls back to a built-in default when absent. */
  blockMessage?: string;
  /**
   * (topic/moderation only) Use the judge model's own explanation as the block
   * response. The judge is asked to return `{ score, message }`; on block the
   * `message` is returned to the client, falling back to `blockMessage` (then a
   * built-in default) when the judge fails or returns none.
   */
  useJudgeResponse?: boolean;
  /**
   * (topic/moderation only) Inject the rule's instruction (allowedTopics / systemPrompt)
   * into the outgoing request system prompt so the serving model self-enforces. Soft:
   * this steers the model, it does not guarantee a block. Mutates the request payload.
   * Independent of the judge: a rule may inject and/or judge (request/response) in any
   * combination. Injection always applies to the request regardless of `target`.
   */
  inject?: boolean;
  /**
   * (request/both judge rules) How often the request judge runs in a tool-call loop. 'every' (default when
   * absent) judges every round; 'first' skips a tool round only when this server already judged the same start of
   * the conversation with this rule, router and token, and it passed. No effect on Passthrough routers. The
   * response side is never skipped.
   */
  requestRounds?: 'every' | 'first';
  /** (request/both judge rules) Which text of a request the rule checks. Absent = 'new'. */
  requestScope?: GuardrailScope;
}

/**
 * Which text of a request is checked (RLY-643).
 * 'user': what the user wrote in the open turn (with none, the last user message).
 * 'new': that, plus tool results since the last model reply (with no new user text or tool result, the last
 * user message), a trailing prefill, and every system and developer text wherever it is. 'conversation':
 * everything the request carries. The last model reply is the last model turn that a user or tool message
 * follows. A turn stays open across tool rounds: only a reply to the model with no tool result closes it.
 */
export type GuardrailScope = 'user' | 'new' | 'conversation';

/** Content guardrail configuration for a router (#77). Presence of this config activates guardrails — no separate enabled flag. Each rule carries its own block/log action. */
export interface GuardrailConfig {
  /** When true, run built-in prompt-injection detection on every request (top-level, not a rule). A hit blocks and is logged. */
  detectInjection?: boolean;
  /** Which text the injection detection checks. Absent = 'new'. */
  injectionScope?: GuardrailScope;
  /** Ordered list of rules evaluated in sequence; first match wins. */
  rules: GuardrailRule[];
}

/** How a PII policy treats a match (ROUT-565). */
export type PiiMode = 'redact' | 'reversible';

/** PII entity types detected and scrubbed before forwarding (#76). */
export type PiiEntity = 'EMAIL' | 'PHONE' | 'CREDIT_CARD' | 'SSN' | 'IBAN';

/**
 * A PII policy with its own entity set, patterns, direction, and streaming
 * buffer (#76). All enabled policies are merged per-direction at scrub time.
 */
export interface PiiPolicy {
  /** Default true when absent. */
  enabled?: boolean;
  entities?: PiiEntity[];
  customPatterns?: string[];
  /** Which side(s) to scrub: request input, model response, or both. */
  target: GuardrailTarget;
  /**
   * `redact` (default when absent): matches are replaced with a fixed label and are gone.
   * `reversible`: matches are replaced with numbered placeholders (`[EMAIL_1]`) that the
   * answer returned to the client gets swapped back to the original values. The map lives
   * in memory for one request only. A reversible policy masks the request (`target`
   * `request` or `both`); it has no response-side redaction.
   */
  mode?: PiiMode;
  /**
   * Suffix buffer size (chars) for streaming response scrubbing. The last N chars
   * are held back until the next chunk arrives, so patterns spanning chunk
   * boundaries are caught. Defaults to 30. Only relevant when `target` includes
   * response. When several response policies are active the largest value wins.
   */
  outputBufferSize?: number;
}

/**
 * PII detection and scrubbing configuration for a router (#76). Just a list of
 * policies; the presence of at least one enabled policy activates
 * scrubbing. Each policy controls its own entity set, patterns, and direction.
 */
export interface PiiConfig {
  /** Policies merged per-direction at scrub time. */
  policies: PiiPolicy[];
}

export type RouterRole = 'viewer' | 'editor' | 'admin';

export interface RouterMember {
  userId: string;
  role: RouterRole;
  /**
   * How the membership came about. 'creator' = added automatically when the
   * user created the router (does not restrict them); 'assigned' = granted by
   * an admin (restricts the user to their routers). Missing = legacy, read as
   * 'assigned'.
   */
  origin?: 'creator' | 'assigned';
  /** Response-only (never stored): hash of this member, to send back as `revision` on a write. */
  revision?: string;
}

export interface TokenModelRef {
  modelId: string;
  /** How these limits interact with the router/global limits */
  limitsMode?: LimitsMode;
  /** Per-token usage limit overrides for this model */
  limits?: Limit[];
  /** @deprecated use limits instead */
  thresholds?: BudgetThresholds;
}

export interface RouterToken {
  id: string;
  /** Router token (stored in plaintext; file permissions protect it) */
  token: string;
  /** First 10 characters of the token, for display purposes */
  tokenSnippet?: string;
  createdAt: string; // ISO 8601
  /** ISO 8601 timestamp of last use (updated on each authenticated request) */
  lastUsedAt?: string;
  /** Response-only (never stored): hash of this token without its secret and `lastUsedAt`. */
  revision?: string;
  /** ISO 8601 expiry timestamp; absent or null means never expires */
  expiresAt?: string;
  /** Per-token model-specific budget overrides */
  models?: TokenModelRef[];
  /** Optional labels/tags to identify this token's usage */
  labels?: string[];
  /** Free-form access scopes/labels granted to this token */
  scopes?: string[];
  /** Arbitrary key-value metadata attached to this token, forwarded to usage records */
  tags?: Record<string, string>;
  /** Account of this installation (local or SSO) the token is assigned to; absent = not assigned (ROUT-1359). */
  userId?: string;
}

/** A saved prompt preset for the playground (#99). */
export interface PlaygroundPreset {
  id: string;
  name: string;
  systemPrompt: string;
  messages?: Array<{ role: 'user' | 'assistant'; content: string }>;
}


/** Default TTFT timeout per model attempt (ms) for a new router. Single source for CLI,
 *  service and dashboard. 30 s stays above typical first-token latency (small models 1-2 s,
 *  reasoning models more) so healthy providers are not failed over spuriously. */
export const DEFAULT_ROUTER_TIMEOUT_MS = 30000;

/** Providers that run on local/slow hardware: a cold model can exceed the default TTFT timeout (ROUT-505). */
export const LOCAL_SLOW_PROVIDERS = ['ollama', 'custom', 'omniroute'];
/** Timeout suggested to routers that include a local provider. */
export const RECOMMENDED_LOCAL_TIMEOUT_MS = 30000;

/** True when a TTFT timeout is set (0 = off) but below what a cold local model needs. */
export function isLowTimeoutMs(timeoutMs: number | undefined): boolean {
  const t = timeoutMs ?? DEFAULT_ROUTER_TIMEOUT_MS;
  return t > 0 && t < 10000;
}

/** True when `modelId` (`provider/model`) runs on a local/slow provider. */
export function isLocalSlowModel(modelId: string): boolean {
  return LOCAL_SLOW_PROVIDERS.includes(modelId.split('/')[0] ?? '');
}

/** True when the TTFT timeout is low and the router has a model on a local provider. */
export function slowProviderTimeoutWarning(timeoutMs: number | undefined, modelIds: string[]): boolean {
  return isLowTimeoutMs(timeoutMs) && modelIds.some(isLocalSlowModel);
}

/** A passthrough router rule: requests whose body `model` matches go to one of the router's own models. */
export interface PassthroughException {
  /** Stable identity, generated by the service when the rule is created and never recomputed. */
  id: string;
  /** Matched against the request body's `model`. Exact, case-sensitive; `*` = any sequence (incl. empty). */
  match: string;
  /** One of this router's real `models[].modelId` (never the sentinel). */
  targetModelId: string;
}

/**
 * Deprecated names of the router inhibit switches, each the opposite of its replacement
 * (`allowX` = not `inhibitX`). The router API still accepts and returns them for existing clients;
 * stored routers do not carry them (ROUT-1149).
 */
export interface LegacyRouterSwitches {
  /** @deprecated Use `inhibitCacheRewrites`. */
  allowCacheRewrites?: boolean;
  /** @deprecated Use `inhibitCostlierModels`. */
  allowCostlierModels?: boolean;
}

/** Who serves the auxiliary requests: the model the client asked for, or the dedicated `modelIds` (in order, the rest are fallbacks). */
export const AUXILIARY_SERVE_WITH = ['client-model', 'models'] as const;
export type AuxiliaryServeWith = typeof AUXILIARY_SERVE_WITH[number];

export interface AuxiliaryRequestsConfig {
  enabled: boolean;
  serveWith?: AuxiliaryServeWith;
  /** Chat models, in order; required and not empty with `serveWith: 'models'`, absent otherwise. */
  modelIds?: string[];
}

export interface RouterConfig {
  id: string;
  name: string;
  slug?: string;
  description?: string;
  /** Absent means 'router' — every router stored before this field existed. */
  kind?: RouterKind;
  /** Meaningful only when `kind === 'orchestrator'`; absent/ignored for 'router'. */
  candidates?: OrchestratorCandidateRef[];
  tokens: RouterToken[];
  members: RouterMember[];
  /** ID of the ModelConfig to use for routing decisions (deprecated, use policies instead) */
  routingModelId?: string;
  /** Whether auto-routing via prompt is enabled. If false, typical load-balancing/fallback logic may apply instead. (deprecated) */
  autoRouting?: boolean;
  /** Optional fallback routing models used if the primary routing model fails (deprecated) */
  fallbackRoutingModelIds?: string[];

  /** Ordered list of routing policies applied to requests */
  policies?: RoutingPolicy[];
  /** Response-only (never stored): what the routing really applies, see {@link RouterEffectiveRouting}. */
  effectiveRouting?: RouterEffectiveRouting;
  /** Response-only (never stored, ignored in a body): advice about the routing set-up. `[]` = none; absent on an orchestrator. */
  routingWarnings?: RouterRoutingWarning[];
  /** Response-only (never stored, ignored in a body): hash of the stored router, see `revision` in the API docs. */
  revision?: string;
  /** How policy results become the candidate order. Absent means 'default'; ignored when a routing profile is bound. */
  rankingAlgorithm?: RankingAlgorithmId;
  /** Settings of the 'decision-model' algorithm; ignored when a routing profile is bound. */
  rankingDecision?: RankingDecisionConfig;
  models: RouterModelRef[];
  /** TTFT timeout per model attempt (ms). If the first response byte hasn't arrived
   *  within this time, the attempt is aborted and the next candidate is tried.
   *  Does not limit total response duration. `0` disables the timeout: the attempt
   *  waits as long as the provider takes. Default: DEFAULT_ROUTER_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Content guardrails: input blocklist + prompt-injection detection (#77) */
  guardrails?: GuardrailConfig;
  /** PII detection and scrubbing before requests reach the model (#76) */
  pii?: PiiConfig;
  /** Per-router notification override: channel IDs to dispatch this router's events to (#91) */
  notifications?: { channels: string[] };
  /** Named saved prompts for the playground (#99) */
  playgroundPresets?: PlaygroundPreset[];
  /**
   * Active routing profile id. Absent means custom: the router's own
   * `policies` are used. Same contract for the two ids below.
   */
  routingProfileId?: string;
  /**
   * Active optimizer profile id. Three states: absent = custom (the router's own
   * `optimizers` are used), an id = that profile, `null` = profile mode with no
   * profile (no optimizer step runs; saved custom steps are kept but unused).
   */
  optimizerProfileId?: string | null;
  /**
   * Active security profile id. Same three states as `optimizerProfileId`:
   * absent = custom (`guardrails`/`pii`), id = profile, `null` = no profile (no guardrail, no PII policy).
   */
  securityProfileId?: string | null;
  /**
   * Security switch (ROUT-924). Only `true` runs guardrails and PII on the router; absent or `false` = off,
   * the saved guardrails/PII configuration is kept untouched. Off for every new router; the one-time
   * migration sets `true` only where the security config has effect today.
   */
  securityEnabled?: boolean;
  /**
   * With the security checks on, forward unread what they cannot read (RLY-702): a path that is not
   * another address of a readable format, an input made only of token numbers, the
   * `previous_response_id` of a compaction and an answer in an unreadable content type. Absent = false,
   * never set by a default. No effect while the checks are off. Kinds `router` and `passthrough` only.
   */
  forwardUnreadableRequests?: boolean;
  /** @deprecated renamed to routingProfileId; migrated at startup. */
  profileId?: string;
  /**
   * Optimizers switch (ROUT-923). Only `true` runs the optimizer pipeline; absent or `false` = off,
   * the saved optimizer configuration is kept untouched. Off by default: never set by a
   * default, only by the operator or by the one-time migration of existing routers.
   */
  optimizersEnabled?: boolean;
  /** Prompt/context optimizer pipeline. Runs only when `optimizersEnabled` is true; step order = execution order */
  optimizers?: OptimizerConfig;
  /** Per-attempt context compaction and context check. Absent = mode `never`, context check on. Kind `router` only. */
  compactor?: CompactorConfig;
  /** Optional rewrite of the final text answer (ROUT-562). Absent or `enabled: false` = no effect. Kind `router` only. */
  rewrite?: RewriteConfig;
  /**
   * Capture prompts and model answers in this router's traces. Off by default:
   * a trace carries metadata only (models, scores, tokens, cost, latency).
   */
  traceContent?: boolean;
  /**
   * Where the model's reasoning reaches the client (ROUT-1334). Absent = as the provider sends it (no conversion).
   * `standard` = the standard field of each endpoint: `reasoning_content` on chat completions, `thinking`
   * blocks on /v1/messages, `reasoning` items on /v1/responses. `hide` = removed (applied by ROUT-1335).
   */
  reasoningOutput?: 'standard' | 'hide';
  /**
   * On a moderation refusal returned as an error, try another model of this router on a
   * different provider (at most two). Off by default: the client gets the original error.
   */
  moderationFallback?: boolean;
  /**
   * Priority router for the `quota-reserve` policy (ROUT-573): it keeps using a quota-based model
   * below the reserve threshold, while the other routers try pay-per-use models first. Absent = false.
   */
  quotaPriority?: boolean;
  /**
   * Quota models last (ROUT-1059): a model of a connection that draws on a quota (`isQuotaModel`) goes
   * after the other candidates, the same way as a demoted model; never removed. A model the request names
   * explicitly is not demoted. Absent = false (existing routers); creation writes `true` by default. Kind `router` only.
   */
  quotaLastResort?: boolean;
  /**
   * Hourly token alert on the quota models of this router (ROUT-1062): when input + output tokens of one
   * UTC hour exceed `tokensPerHour`, the `budget.quota_consumption_high` event is emitted once for that hour.
   * Absent = no alert; nothing sets it by default. Kind `router` only.
   */
  quotaConsumptionAlert?: QuotaConsumptionAlert;
  /**
   * Consumption alerts over the last 60 minutes (ROUT-1138): quota tokens per hour and cache write tokens per
   * message, notified as `budget.quota_rate_exceeded` / `budget.cache_writes_exceeded`. Absent = off; nothing
   * sets it by default. Kind `router` only.
   */
  usageAlerts?: UsageAlertsConfig;
  /**
   * When the request continues a tool-call loop (last message is a tool result), serve the model
   * chosen at the first round of the turn without scoring again. Off by default.
   */
  keepModelInToolLoop?: boolean;
  /**
   * Auxiliary requests of a client (title, summary, topic detection, ...): which model serves them.
   * Absent = off, nothing is decided for them (ROUT-1220). Kind `router` only.
   */
  auxiliaryRequests?: AuxiliaryRequestsConfig;
  /**
   * Keeps optimizers and the compactor from rewriting the part of the conversation already sent to a
   * provider with prompt cache, which would drop the cached prefix. Absent or `false` = nothing is
   * inhibited (ROUT-1149). Changed with the optimizers permission, on top of `router:write`.
   */
  inhibitCacheRewrites?: boolean;
  /**
   * Keeps this router from serving a model more expensive than the one the client asked for: that model
   * becomes a price ceiling. Absent or `false` = nothing is inhibited (ROUT-1149).
   */
  inhibitCostlierModels?: boolean;
  /** Call configuration used when no routing profile is bound (a bound profile wins entirely). */
  callConfig?: CallConfig;
  /** Destination constraints on declared privacy metadata; merged with a bound routing profile's. */
  privacyRequirements?: PrivacyRequirements;
  /** Passthrough only. Ordered; first match wins. Evaluated only on the token-authenticated lanes. */
  exceptions?: PassthroughException[];
}

/**
 * One place a model is used, as reported before deleting it: a router of any kind,
 * a user profile or an experiment. Deleting with cascade removes the model from it.
 */
export interface ModelUsage {
  modelId: string;
  type: RouterKind | 'profile' | 'experiment';
  id: string;
  name: string;
}

/** True when the router references the model directly or through one of its tokens. */
export function routerUsesModel(router: RouterConfig, modelId: string): boolean {
  return (router.models ?? []).some(m => m.modelId === modelId) ||
    (router.tokens ?? []).some(t => (t.models ?? []).some(m => m.modelId === modelId));
}

/**
 * True when the model can keep a prompt cache on the provider side (ROUT-1065): the provider is
 * Anthropic (direct or OAuth), or the model prices a cache read below its input price. One definition
 * for every surface that needs it; a model with no price and no Anthropic provider has no known cache.
 */
export function modelHasPromptCache(model: { provider: Provider; cost?: TokenCost | undefined }): boolean {
  if (model.provider === 'anthropic' || model.provider === 'anthropic-oauth') return true;
  const cost = model.cost;
  if (!cost || cost.cachePerMillion === undefined) return false;
  return cost.cachePerMillion < cost.inputPerMillion;
}

/**
 * A personal access token owned by a user: the one credential for automations
 * and MCP clients. Only the SHA-256 hash is stored; the raw value is shown once,
 * at creation. `audience` says which surface accepts it (`mcp` = the /mcp
 * endpoint, `api` = the management API and CLI); the raw value's prefix
 * (`sk-rt-mcp-` / `sk-rt-api-`) carries the same fact.
 */
export interface AccessToken {
  id: string;
  /** User-chosen label, unique per user. Shown in the audit for every use. */
  name: string;
  audience: 'mcp' | 'api';
  /** SHA-256 hash of the raw token. */
  tokenHash: string;
  /** First 14 characters of the raw token, for display. */
  tokenSnippet: string;
  createdAt: string; // ISO 8601
  /** ISO 8601 timestamp of last use. */
  lastUsedAt?: string;
  /** ISO 8601 expiry; mandatory for `api`, absent on an `mcp` token means never expires. */
  expiresAt?: string;
  /** Scope, intersected at use time with the owner's current role. Absent = every permission the owner holds,
   *  except that an MCP token without a scope cannot use tools that change configuration. */
  permissions?: Permission[];
  /** MCP write tools an unscoped token keeps because it predates the explicit-scope rule (ROUT-1093).
   *  Written once by the upgrade migration, never through the API. */
  legacyWriteTools?: string[];
}

export interface UserConfig {
  id: string;
  email: string;
  /** bcrypt hash */
  passwordHash: string;
  roleId: string;
  routerIds: string[];
  /** Personal access tokens minted by this user (MCP and management API). */
  accessTokens?: AccessToken[];
  /** One entry (SHA-256 hash) per signed-in client, at most 10, oldest dropped (ROUT-827). Absent = no session to refresh. */
  refreshTokens?: Array<{ hash: string; createdAt: string }>;
  /** base32-encoded TOTP secret, present when 2FA is enrolled */
  totpSecret?: string;
  totpEnabled?: boolean;
  /** SHA-256 hashed one-time backup codes */
  backupCodes?: string[];
  /** Dashboard display-language preference. Absent means "never chosen". Dashboard-owned list. */
  language?: string;
  /** Where the account comes from. Absent = local (password). `sso` = created and kept in sync by a sign-in system (ROUT-626); `oidc` is the old value, read only through `isSsoAccount`. */
  source?: 'local' | 'sso' | 'oidc';
  /** SSO accounts: the sign-in system (`SsoProvider.id`) the identity belongs to. Kept as history when the system is deleted. */
  ssoProviderId?: string;
  /** SSO accounts: the intrinsic identity at the IdP (OIDC `sub`, GitHub numeric id). With `ssoProviderId` it is the identity key; the email is display only. */
  externalId?: string;
  /** SSO accounts: when the last IdP login succeeded (ISO). The session cannot be refreshed past the system's `sessionMaxHours` from here. */
  ssoLoginAt?: string;
  /** SSO accounts: set when the IdP login was refused (no mapped group). Every session and token answers 401 `account_suspended` until the next successful SSO login. */
  suspendedAt?: string;
}

export interface RoleConfig {
  id: string;
  name: string;
  permissions: Permission[];
}

export interface ModuleRecord {
  id: string;
  enabled: boolean;
  config?: unknown;
}

export type Permission =
  | 'router:read'
  | 'router:write'
  | 'model:read'
  | 'model:write'
  | 'user:read'
  | 'user:write'
  | 'report:read'
  | 'settings:read'
  | 'settings:write'
  | 'notification:write'
  | 'token:read'
  | 'token:write'
  | 'role:write'
  | 'modules:read'
  | 'audit:read'
  | 'connections:read'
  | 'connections:manage'
  | 'resilience:read'
  | 'resilience:manage'
  | 'profiles:read'
  | 'profiles:manage'
  | 'optimizers:read'
  | 'optimizers:manage'
  | 'experiments:read'
  | 'experiments:manage'
  | 'spend-groups:read'
  | 'spend-groups:manage'
  /** See the MCP servers reached through the gateway. */
  | 'mcpgw:read'
  /** Add, edit, remove upstream MCP servers and choose which of their tools are offered. */
  | 'mcpgw:manage'
  /** Call upstream MCP tools through the gateway (listed tools only). */
  | 'mcpgw:use'
  /** Enable/disable prompt+response capture per system and delete captured text. */
  | 'trace:capture'
  /** See captured prompt/response text. Without it the text is never returned. */
  | 'trace:read'
  /** Export the configuration the caller can read, without secrets. */
  | 'config:export'
  /** Put router/experiment tokens and connection credentials in an export (encrypted with a passphrase). */
  | 'config:secrets'
  /** Import a configuration file. */
  | 'config:import';

// ─── Integration types ────────────────────────────────────────────────────────

export interface PrometheusIntegration {
  id: string;
  type: 'prometheus';
  enabled: boolean;
  authToken?: string;
}

/**
 * Trace export, per integration. Off unless asked for: a trace is one payload per
 * request, so it costs far more than the 60s metric push and has to be opted in.
 */
export interface IntegrationTraces {
  enabled: boolean;
  /** 0..1, exported traces per request. Absent means every trace. */
  sampleRate?: number;
}

export interface OtelIntegration {
  id: string;
  type: 'otel';
  enabled: boolean;
  endpoint: string;
  protocol: 'http' | 'grpc';
  headers?: Record<string, string>;
  traces?: IntegrationTraces;
}

export interface DatadogIntegration {
  id: string;
  type: 'datadog';
  enabled: boolean;
  apiKey: string;
  site: 'datadoghq.com' | 'datadoghq.eu' | 'us3.datadoghq.com' | 'us5.datadoghq.com' | 'ddog-gov.com';
}

export interface GrafanaIntegration {
  id: string;
  type: 'grafana';
  enabled: boolean;
  url: string;
  username: string;
  apiKey: string;
}

export interface InfluxDBIntegration {
  id: string;
  type: 'influxdb';
  enabled: boolean;
  url: string;
  token: string;
  org: string;
  bucket: string;
}

export interface WebhookIntegration {
  id: string;
  type: 'webhook';
  enabled: boolean;
  url: string;
  secret?: string;
  headers?: Record<string, string>;
  traces?: IntegrationTraces;
}

export type Integration =
  | PrometheusIntegration
  | OtelIntegration
  | DatadogIntegration
  | GrafanaIntegration
  | InfluxDBIntegration
  | WebhookIntegration;

export type IntegrationType = Integration['type'];

/** Outcome codes of `POST /api/integrations/:id/test`; surfaces translate the code, `message` is the English text for CLI and logs. */
export const INTEGRATION_TEST_CODES = [
  'metrics_enabled', 'disabled', 'reachable', 'accepted', 'key_valid', 'key_invalid',
  'unauthorized', 'forbidden', 'not_found', 'http_error', 'timeout', 'unreachable',
] as const;
export type IntegrationTestCode = (typeof INTEGRATION_TEST_CODES)[number];

export interface IntegrationTestResult {
  ok: boolean;
  code: IntegrationTestCode;
  /** HTTP status the destination answered with, when it answered. */
  status?: number;
  message: string;
}

export interface TelemetryConfig {
  /** Whether the user has opted in to anonymous install metrics */
  enabled: boolean;
  /** Random UUID generated once at opt-in time, never changes */
  installId: string;
  /** Version that last fired a telemetry ping — absent means not yet tracked */
  lastPingedVersion?: string;
}

export interface ProviderRepo {
  /** Raw base URL of the provider catalog repo (e.g. https://raw.githubusercontent.com/Inebrio/Routerly-Providers/main/) */
  url: string;
  /** Channel override: 'stable' | 'latest' | 'beta'. If omitted, Routerly resolves by version range. */
  channel?: string;
  /** Whether this repo is active. Disabled repos are kept in config but skipped at fetch time. */
  enabled: boolean;
}

/** Causes of a failed catalog repository read (`/api/catalog/status`, `/api/catalog/probe`); surfaces translate the code. */
export const CATALOG_ERROR_CODES = ['http_error', 'timeout', 'unreachable', 'invalid_content', 'checksum_mismatch', 'no_file'] as const;
export type CatalogErrorCode = (typeof CATALOG_ERROR_CODES)[number];

export interface CatalogErrorCause {
  code: CatalogErrorCode;
  /** File that failed: `index.json`, the channel file or `providers.json`. */
  file: string;
  /** HTTP status, for `http_error`. */
  status?: number;
  /** Routerly version the index had no file for, for `no_file`. */
  version?: string;
}

// ─── Update channels ─────────────────────────────────────────────────────────

/** Update channels an instance can follow, by their current names. */
export const UPDATE_CHANNELS = ['latest', 'current', 'next', 'stable', 'develop'] as const;
export type UpdateChannel = (typeof UPDATE_CHANNELS)[number];

/** What may legally sit in `Settings.channel`: a channel name, or a version tag. */
export type UpdateChannelSetting = UpdateChannel | (string & {});

export interface NormalizedUpdateChannel {
  /** Canonical value to resolve and to persist. Every input passes through verbatim. */
  channel: string;
}

/**
 * `undefined`/`''` resolve to `'latest'`. Every other value passes through verbatim,
 * with no case folding and no trimming. Pure: no I/O, no logging, no throwing.
 */
export function normalizeUpdateChannel(value: string | undefined): NormalizedUpdateChannel {
  if (value === undefined || value === '') {
    return { channel: 'latest' };
  }
  return { channel: value };
}

const VERSION_TAG_PATTERN = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;

/** True for a channel name or a version tag. */
export function isValidUpdateChannel(value: string): boolean {
  return (UPDATE_CHANNELS as readonly string[]).includes(value)
    || VERSION_TAG_PATTERN.test(value);
}

/** The rejection message, so service and CLI cannot drift. */
export const UPDATE_CHANNEL_ERROR = 'Invalid channel. Accepted values: latest, current, next, stable, develop, or a version tag such as v0.4.0.';

export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export interface Settings {
  port: number;
  host: string;
  /** Whether to serve the dashboard at /dashboard */
  dashboardEnabled: boolean;
  logLevel: LogLevel;
  /**
   * Public base URL of the service (e.g. https://routerly.example.com).
   * Used in the dashboard "How to connect" section when the dashboard is served
   * from a different host/port than the service itself.
   * If omitted, the dashboard falls back to window.location.origin.
   */
  publicUrl?: string;
  /** Optional notification channels configuration */
  notifications?: NotificationsConfig;
  /** Distribution channel for updates: 'latest' | 'current' | 'next' | 'stable' | 'develop' | vX.Y.Z tag */
  channel?: UpdateChannelSetting;
  /** Whether to expose the Prometheus-compatible /metrics endpoint (default true) */
  metricsEnabled?: boolean;
  /** Optional Bearer token required to access /metrics. Absent means no auth. */
  prometheusAuthToken?: string | undefined;
  /** Anonymous install metrics opt-in. Absent means the user has not been asked yet. */
  telemetry?: TelemetryConfig;
  /** When true, all users must enroll in and pass 2FA before accessing the API */
  requireMfa?: boolean;
  /** Instance-wide default dashboard language for users who haven't picked their own yet. Dashboard-owned code list; absent means English. */
  defaultLanguage?: string;
  /** Configured integrations (metrics exporters, webhooks, etc.) */
  integrations?: Integration[];
  /** Provider catalog repos. Fetched at runtime via HTTP. First repo takes precedence on conflict. */
  providerRepos?: ProviderRepo[];
  /** Usage/billing history retention policy. Absent = no policy configured (unbounded). */
  usageRetention?: UsageRetentionConfig;
  /** Hours captured prompt/response text is kept in traces. Absent = 24. 0 = never stored (live side channel only). */
  traceContentRetentionHours?: number;
  /** Old single OIDC config: read only by the migration to `sso-providers.json` (ROUT-626), then removed. */
  sso?: LegacySsoConfig;
  /** `disabled` = only single sign-on can log in (ROUT-626). Absent = `enabled`. */
  localLogin?: 'enabled' | 'disabled';
  /** Set by `routerly auth local-login enable --recovery`; the service records it in the audit log and clears it. */
  localLoginRecoveredAt?: string;
}

/** Retention/rotation policy for the usage history (RTR-06). Both knobs optional and independent. */
export interface UsageRetentionConfig {
  /** Drop records older than this many days. Omitted = no age-based limit. */
  maxAgeDays?: number;
  /** Keep the file under this size in MB, dropping the oldest records first. Omitted = no size limit. */
  maxSizeMb?: number;
}

/** State of the periodic retention sweep, kept in memory by the service (ROUT-1243). `null` until a round started since boot. */
export interface SweepStatus {
  running: boolean;
  lastStartedAt: string;
  /** End of the last round that finished; null while the first one runs. */
  lastFinishedAt: string | null;
  /** End of the last round that succeeded for every file; null if none did yet. */
  lastSuccessAt: string | null;
  /** Error of the last finished round (no absolute paths); null after a clean round. */
  lastError: { at: string; message: string } | null;
  /** Records removed by the last finished round (not a total since boot). */
  removed: { usage: number; activity: number; traceContent: number };
}

/** Size and content of one history file. A missing file is 0, 0, null. */
export interface UsageFileStats {
  bytes: number;
  records: number;
  /** Oldest record timestamp; null when no record has a readable one. */
  oldestAt: string | null;
}

/** `GET /api/usage/storage` (ROUT-1243). */
export interface UsageStorage {
  usage: UsageFileStats;
  activity: UsageFileStats;
  retention: {
    /** null = no limit configured. */
    usageRetention: UsageRetentionConfig | null;
    /** Effective hours: an absent setting reads as 24. */
    traceContentRetentionHours: number;
  };
  sweep: SweepStatus | null;
}

// ─── Update info ─────────────────────────────────────────────────────────────

/** Available channels and version tags from GitHub Releases. */
export interface AvailableReleases {
  /** Named channels (e.g. 'latest', 'current', 'next', 'stable', 'develop') */
  channels: string[];
  /** Version each named channel points to right now (e.g. { stable: '0.6.0' }); a channel that cannot be resolved is omitted */
  channelVersions?: Record<string, string>;
  /** Set when GitHub could not be queried (nothing resolved): why, so clients explain the empty list */
  errorCode?: UpdateErrorCode;
  /** Semver version tags (e.g. 'v0.2.0', 'v0.1.5') */
  versions: string[];
}

/** Result of a version update check against GitHub Releases. */
export interface UpdateInfo {
  /** Whether a newer version is available */
  available: boolean;
  /** Version string currently running (e.g. '0.1.5') */
  currentVersion: string;
  /** Latest version found in the resolved channel (e.g. '0.2.0') */
  latestVersion: string;
  /** Channel or tag that was checked (e.g. 'latest', 'current', 'v0.2.0') */
  channel: string;
  /** URL to the GitHub release page */
  releaseUrl?: string;
  /** ISO-8601 timestamp of the last check */
  checkedAt: string;
  /**
   * Outcome of the check: `ok` (compared against the channel), `disabled`
   * (checking is switched off on this instance, no request was made) or
   * `error` (the request failed; `latestVersion` is empty and `available` false) or
   * `no_channel` (the configured channel is not a release channel, e.g. a local
   * build: nothing to check, no request was made, not a failure).
   */
  status: 'ok' | 'disabled' | 'error' | 'no_channel';
  /** Failure kind, present only when `status` is `error`: lets clients translate the message */
  errorCode?: UpdateErrorCode;
  /** Failure reason in English (logs, CLI --json), present only when `status` is `error` */
  error?: string;
}

/** Why an update lookup failed: channel without release (404), GitHub limit, network. */
export type UpdateErrorCode = 'channel_not_found' | 'rate_limited' | 'network';

// ─── Notification config types ────────────────────────────────────────────────

export type EmailProvider    = 'smtp' | 'ses' | 'sendgrid' | 'azure' | 'google';
export type NativeProvider   = 'slack' | 'teams' | 'pagerduty' | 'discord';
export type ChannelProvider  = EmailProvider | 'webhook' | NativeProvider | 'dashboard';

/** Recipient targeting for a channel. Empty/undefined arrays = everyone (U5). */
export interface ChannelTargets {
  /** Role IDs whose users are targeted */
  roles?: string[];
  /** Users whose role grants any of these permissions are targeted */
  permissions?: Permission[];
  /** Explicit user IDs targeted */
  users?: string[];
}

interface ChannelBase {
  /** Unique channel identifier generated client-side */
  id: string;
  /** User-defined label shown in the UI */
  name?: string;
  /**
   * Event-name patterns this channel receives (exact, `*`, or `prefix.*`).
   * When non-empty it is the primary routing mechanism; empty/undefined falls
   * back to receive-all for dashboard channels, silence for external channels.
   */
  events?: string[];
  /** Per-channel minimum interval between dispatches in seconds (0 or absent = no cooldown) */
  cooldownSeconds?: number;
  /** Router IDs this channel applies to; empty/absent = all routers */
  routerIds?: string[];
  /** Recipient targeting (U5). Undefined or all-empty = everyone. */
  targets?: ChannelTargets;
}

interface EmailChannelBase extends ChannelBase {
  fromAddress: string;
  fromName?: string;
}

export interface SmtpChannelConfig extends EmailChannelBase {
  provider: 'smtp';
  host: string;
  port: number;
  /** Use TLS/SSL (direct SSL on 465) vs STARTTLS (587/25) */
  secure: boolean;
  username?: string;
  password?: string;
}

export interface SesChannelConfig extends EmailChannelBase {
  provider: 'ses';
  region: string;
  /** Optional if using IAM instance role */
  accessKeyId?: string;
  secretAccessKey?: string;
}

export interface SendGridChannelConfig extends EmailChannelBase {
  provider: 'sendgrid';
  apiKey: string;
}

export interface AzureChannelConfig extends EmailChannelBase {
  provider: 'azure';
  connectionString: string;
}

export interface GoogleChannelConfig extends EmailChannelBase {
  provider: 'google';
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

export interface WebhookChannelConfig extends ChannelBase {
  provider: 'webhook';
  url: string;
  method?: 'POST' | 'GET';
  /** Optional HMAC-SHA256 signing secret sent as X-Routerly-Signature */
  secret?: string;
}

export interface SlackChannelConfig extends ChannelBase {
  provider: 'slack';
  botToken: string;
  channelId: string;
}

export interface TeamsChannelConfig extends ChannelBase {
  provider: 'teams';
  webhookUrl: string;
}

export interface PagerDutyChannelConfig extends ChannelBase {
  provider: 'pagerduty';
  integrationKey: string;
}

export interface DiscordChannelConfig extends ChannelBase {
  provider: 'discord';
  webhookUrl: string;
}

/** In-dashboard inbox channel (U5). No secrets; delivery is the in-app inbox. */
export interface DashboardChannelConfig extends ChannelBase {
  provider: 'dashboard';
}

export type NotificationChannel =
  | SmtpChannelConfig
  | SesChannelConfig
  | SendGridChannelConfig
  | AzureChannelConfig
  | GoogleChannelConfig
  | WebhookChannelConfig
  | SlackChannelConfig
  | TeamsChannelConfig
  | PagerDutyChannelConfig
  | DiscordChannelConfig
  | DashboardChannelConfig;

/**
 * Secret fields per channel provider. Authoritative source of truth shared by
 * service (for redaction), dashboard (for edit form), and CLI (for edit command).
 */
export const CHANNEL_SECRET_FIELDS: Record<ChannelProvider, string[]> = {
  smtp:       ['password'],
  ses:        ['secretAccessKey'],
  sendgrid:   ['apiKey'],
  azure:      ['connectionString'],
  google:     ['clientSecret', 'refreshToken'],
  webhook:    ['secret'],
  slack:      ['botToken'],
  teams:      ['webhookUrl'],
  pagerduty:  ['integrationKey'],
  discord:    ['webhookUrl'],
  dashboard:  [],
};

/** Secret fields a channel works without; PATCH `null` (CLI `--clear-<field>`) removes them. */
export const OPTIONAL_CHANNEL_SECRET_FIELDS: Partial<Record<ChannelProvider, string[]>> = {
  smtp:    ['password'],
  ses:     ['secretAccessKey'],
  webhook: ['secret'],
};

/** Top-level notifications configuration */
export interface NotificationsConfig {
  channels?: NotificationChannel[];
}

/** Severity of a system notification event (#89) */
export type NotificationSeverity = 'info' | 'warning' | 'critical';

/**
 * Canonical system event taxonomy (#89). Single source of truth shared by
 * service, dashboard and CLI. `emitEvent` accepts any string, but these are the
 * events Routerly emits.
 */
export const NOTIFICATION_EVENTS = [
  'provider.error',
  'provider.degraded',
  'provider.recovered',
  'provider.rate_limited',
  'routing.no_candidates',
  'routing.fallback_used',
  'auth.login_failed',
  'auth.token_invalid',
  'config.model_added',
  'config.model_deleted',
  'config.model_unavailable',
  'config.model_restored',
  'config.router_created',
  'config.router_deleted',
  'budget.threshold_reached',
  'budget.exceeded',
  'budget.reset',
  'budget.quota_threshold_reached',
  'budget.quota_exhausted',
  'budget.quota_reset',
  'budget.quota_consumption_high',
  'budget.quota_rate_exceeded',
  'budget.cache_writes_exceeded',
  'system.startup',
  'system.shutdown',
  'system.update_available',
  'system.permissions_unsafe',
] as const;

/** One of the canonical {@link NOTIFICATION_EVENTS} names. */
export type NotificationEvent = (typeof NOTIFICATION_EVENTS)[number];

/** One event of a correlated incident, in the order it was emitted (T50). */
export interface NotificationIncidentEvent {
  event: string;
  severity: NotificationSeverity;
  timestamp: string; // ISO 8601
  details: Record<string, unknown>;
}

/** A persisted in-app inbox notification (#91) */
export interface NotificationInboxItem {
  id: string;
  event: string;
  severity: NotificationSeverity;
  timestamp: string; // ISO 8601
  details: Record<string, unknown>;
  /**
   * Trace ID shared by every event of the same incident. Events emitted with
   * the same trace ID collapse into this single item instead of piling up.
   */
  traceId?: string;
  /**
   * The incident's full event sequence, oldest first. Present only once a
   * second event correlates: a lone event keeps its data in the fields above.
   * The top-level `event`/`severity`/`details` mirror the most severe entry.
   */
  events?: NotificationIncidentEvent[];
  /** User IDs that have marked this item as read */
  readBy: string[];
  /**
   * User IDs that have dismissed (deleted) this item. Per-user soft delete:
   * the item stays in storage but is hidden from each listed user's inbox.
   */
  deletedBy?: string[];
  /**
   * User IDs allowed to see this item (U5). Undefined = visible to everyone
   * (legacy items and items from untargeted dashboard channels).
   */
  recipients?: string[];
}

// ── Backward-compat aliases (used by service code) ────────────────────────────
export type SmtpEmailConfig     = SmtpChannelConfig;
export type SesEmailConfig      = SesChannelConfig;
export type SendGridEmailConfig = SendGridChannelConfig;
export type AzureEmailConfig    = AzureChannelConfig;
export type GoogleEmailConfig   = GoogleChannelConfig;
export type EmailConfig =
  | SmtpChannelConfig
  | SesChannelConfig
  | SendGridChannelConfig
  | AzureChannelConfig
  | GoogleChannelConfig;

// ─── Trace types ─────────────────────────────────────────────────────────────

/** A single entry in a request trace log */
/**
 * Details of the `router:promotion-guard` trace entry (ROUT-1067): on a router that inhibits costlier
 * models, what the model named by the client put out of reach. Prices are the average of input and output,
 * USD per 1M tokens.
 */
export interface PromotionGuardTrace {
  /** Model name the client sent. */
  requested: string;
  /** Models of the router that name designates. */
  matched: string[];
  /** Highest price a candidate may have. Null = the requested model has no price, so nothing is excluded. */
  ceiling: number | null;
  /** Candidates removed before policies, ranking and fallback because they cost more. */
  excluded: { model: string; price: number }[];
  /** Candidates kept because their price is unknown and cannot be compared. */
  priceUnknown: string[];
}

export interface TraceEntry {
  panel: string;
  message: string;
  details: Record<string, unknown>;
  /** Pipeline phase that produced the entry. Absent on traces recorded before 0.4.0 */
  phase?: string;
  /** Module that produced the entry, read from the `module:event` message prefix */
  module?: string;
  /** Epoch ms at emit time */
  at?: number;
  /**
   * Prompts and responses. Only present when trace content capture is enabled:
   * `details` carries metadata and is always safe to keep, this is not.
   */
  content?: Record<string, unknown>;
  /**
   * Set on entries an orchestrator's candidate router published while it was processed or served
   * (ROUT-943). Absent = the router that was called (the orchestrator itself, or a plain router).
   */
  router?: { id: string; name: string };
}

// ─── Usage & Cost types ───────────────────────────────────────────────────────

export type CallOutcome = 'success' | 'error' | 'budget_exceeded' | 'timeout' | 'blocked';

export const CALL_TYPES = ['routing', 'completion', 'guardrail', 'judge', 'compaction', 'rewrite'] as const;

export type CallType = (typeof CALL_TYPES)[number];

/**
 * True for a call the client actually asked for. Routing, guardrail, judge and compaction
 * calls are Routerly's own overhead: every "what did the client spend" figure
 * excludes them. Records written before `callType` existed carry none, and back
 * then everything tracked was a completion.
 */
export function isCompletionCall(callType?: CallType): boolean {
  return callType !== 'routing' && callType !== 'guardrail' && callType !== 'judge' && callType !== 'compaction' && callType !== 'rewrite';
}

/**
 * True when a rule makes the proxy hold the whole response before releasing it:
 * an enabled rule that blocks and judges the response. Single source for the
 * service buffering, the Security page warning and the Playground stream toggle.
 */
export function blocksResponseStreaming(rules: readonly Pick<GuardrailRule, 'enabled' | 'block' | 'target'>[] | undefined): boolean {
  return rules?.some(r => r.enabled !== false && r.block === true && (r.target === 'response' || r.target === 'both')) ?? false;
}

/**
 * Where the routing memory of a conversation stood on a routing call (ROUT-1301): the session the `llm` policy keeps
 * with `memory: true`. `turn` is the number of this turn; `loggedTurns` the register entries sent with the call (after
 * a compaction, so not the historical total). `no_identity`: the conversation has no user input to remember it by,
 * no register was read or written, and `turn` and `loggedTurns` are 0 (never show them).
 */
export interface RoutingMemoryStat {
  turn: number;
  loggedTurns: number;
  state: 'new' | 'continued' | 'compacted' | 'no_identity';
}

/**
 * A prompt-cache miss caused by a model change (ROUT-1108): the conversation's context was
 * cached on another model within its TTL, so this call had to write it again. Set only on the
 * call that switched; absent when the cache was still on the same model, expired, or the
 * history was compacted.
 */
export interface CacheSwitchStat {
  /** Model that held the context in cache before this call. */
  fromModel: string;
  /** Context tokens the previous model had cached (its last call's cache read plus write). */
  contextTokens: number;
  /** Tokens of the context this call did not read from cache, capped at `contextTokens`. Null when the provider reported no token counts. */
  rewrittenTokens: number | null;
  /** USD of the rewritten tokens at this model's input price (cache write price when the provider reports writes). Null when the model has no price or the tokens are unknown. */
  cost: number | null;
  reason: 'model_change';
  /**
   * Set when the `inertia` policy in `always` mode held a model and this call was answered by another one (ROUT-1214): why the hold
   * ended (the engine released it) or `upstream_failed` (the held model was tried and failed). Absent when the hold was kept or not set.
   */
  pinReleased?: PinReleaseReason | 'upstream_failed';
}

/** What a routing call (`callType: 'routing'`) decided for: the kind of policy that made it (ROUT-1102). */
export const ROUTING_PURPOSES = ['llm', 'semantic-intent', 'decision', 'call-config', 'ranking'] as const;
export type RoutingPurpose = (typeof ROUTING_PURPOSES)[number];

/** One provider quota window as read from the response headers of the call (ROUT-1102). */
export type UsageQuotaReading = Pick<QuotaReading, 'window' | 'unit' | 'used' | 'limit' | 'resetsAt' | 'readAt'>;
/**
 * Health of one model for requests with tools, over the last five minutes (ROUT-1128).
 * `null` on ModelHealth.toolRequests means no such request in the window: no data, not 0.
 */
export interface ToolRequestHealth {
  total: number;
  errors: number;
  errorRate: number;
  status: 'healthy' | 'degraded' | 'unavailable' | 'nodata';
}

/** Per-model operational status returned by GET /api/health/providers (and the health MCP tool). */
export interface ModelHealth {
  modelId: string;
  name: string;
  provider: string;
  status: 'healthy' | 'degraded' | 'unavailable' | 'nodata';
  errorRate: number;
  p95LatencyMs: number | null;
  requestsLastHour: number;
  lastSuccessAt: string | null;
  circuitState: ResilienceState;
  cooldownUntil: number | null;
  lockoutUntil: number | null;
  toolRequests: ToolRequestHealth | null;
}

export interface UsageRecord {
  id: string;
  timestamp: string; // ISO 8601
  routerId: string;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  /**
   * Input tokens READ from the provider prompt cache (subset of inputTokens, charged at cachePerMillion rate).
   * Present, 0 included, when the provider reported it; absent = not measured, never an invented 0 (ROUT-1135).
   */
  cachedInputTokens?: number;
  /** Input tokens WRITTEN to the provider prompt cache (subset of inputTokens, charged at cacheWritePerMillion rate). Same presence rule. */
  cacheCreationInputTokens?: number;
  /**
   * Turn of a client call: a truncated hash of router, caller token and the conversation up to the last
   * user message with new input, so every round of a tool loop carries the same value. No text is stored.
   * Absent on internal calls, on requests without a message history and on records written before 0.6.2.
   */
  taskId?: string;
  /** True when the provider reported no token counts (web providers): the two token fields are 0 only as a placeholder, show "n/a" (ROUT-663). */
  tokensUnknown?: true;
  /** Cost in USD. Null when no ModelConfig was resolved to price against (e.g. Passthrough traffic). */
  cost: number | null;
  /** Latency in ms (from forwarding start to last byte received) */
  latencyMs: number;
  /**
   * Time to first token in ms: from the provider call start to the first output chunk (text, thinking or tool call).
   * Streaming only, absent when not streamed or not measured. Records written before 0.6.2 stored `latencyMs` on
   * non-streamed answers: read it with the shared `streamedTtftMs`.
   */
  ttftMs?: number;
  /** Output chunks of a streamed answer (text, thinking or tool call), same definition as `ttftMs`. Absent before 0.6.2. */
  outputChunks?: number;
  /**
   * Streamed answers only: reasoning tokens the provider counted in `outputTokens` but did not stream (OpenAI
   * `reasoning_tokens` with no thinking chunk). Generated before the first output chunk, so left out of the speed.
   */
  hiddenReasoningTokens?: number;
  /**
   * Time to the first chunk of the ANSWER (text or tool call), from the provider call start. Streaming only; absent when
   * the model sent no answer chunk (reasoning only), when not streamed and on records before ROUT-1330. `ttftMs` stays
   * the first chunk of any kind, so `answerTtftMs - ttftMs` is the time spent reasoning.
   */
  answerTtftMs?: number;
  /** Answer chunks of a streamed call, 0 allowed (reasoning only). Written with `outputChunks`; absent on older records and when not streamed. */
  answerChunks?: number;
  /**
   * Reasoning tokens, a SUBSET of `outputTokens` (never added to it). Absent = not measured, never an invented 0.
   * `reasoningTokensSource`: `provider` (reported by the provider) or `estimate` (output total split by the share of
   * reasoning in what was received).
   */
  reasoningTokens?: number;
  reasoningTokensSource?: 'provider' | 'estimate';
  /**
   * Generation speed: outputTokens / ((latencyMs - ttftMs) / 1000), shared `outputTokensPerSec` (ROUT-1297).
   * Written only when measurable. Records written before 0.6.2 stored (input + output) / latency: never read it,
   * recompute from the raw fields.
   */
  tokensPerSec?: number;
  outcome: CallOutcome;
  errorMessage?: string;
  /**
   * HTTP status of the attempt: the provider's, or the one Routerly answered when it refused itself
   * (503 no model, budget). Absent = unknown (success records, records written before 0.6.2, errors
   * that carry no status); never inferred from the message (ROUT-1098).
   */
  errorStatus?: number;
  /**
   * Set on an `error` record when the provider refused the request for content policy
   * (classifier category `content-safety`). A refusal is an outcome of the request, not a
   * model fault: health scoring and the health report do not count it as an error (ROUT-630).
   */
  moderationRefusal?: true;
  /**
   * Streaming only: the client dropped its connection before the stream ended. The upstream call
   * still completed and was billed, so `outcome` stays what the provider did; this says the client
   * never got all of it (ROUT-563).
   */
  clientAborted?: true;
  /**
   * The request carried tool definitions (`tools`). Absent = no tools, or a record written before 0.6.2.
   * Health scores the tool class (requests with tools) on these records separately (ROUT-1128).
   */
  withTools?: true;
  /**
   * Set on an `error` record for a request with tools when the provider rejected the request itself
   * (`invalid-request`, HTTP 400). Counted as a model fault only in the tool class (ROUT-1128).
   */
  requestRejected?: true;
  /** Whether this call was made by the router (LLM decision) or by the user request */
  callType?: CallType;
  /** Set on every record of an accessory request (ROUT-1110), Routerly's own calls included. Absent = work, also on older records. */
  auxiliary?: AuxiliaryKind;
  /** What the call asked for, from the endpoint it hit: chat, embedding, image, … (T60). Absent on records written before 0.4.0 */
  requestType?: RequestType;
  /** Full trace captured at tracking time (router + model call events) */
  trace?: TraceEntry[];
  /** Request trace ID (matches the id carried by the trace side channel) */
  traceId?: string;
  /** Cost breakdown: input tokens cost in USD (includes cached + cache-write) */
  costInput?: number;
  /** Cost breakdown: output tokens cost in USD */
  costOutput?: number;
  /** Price per 1M input tokens in USD (from model config at call time) */
  priceInput?: number;
  /** Price per 1M output tokens in USD (from model config at call time) */
  priceOutput?: number;
  /** Label of the time-of-day price window applied to the call (ROUT-1041). Absent = base price. */
  priceWindow?: string;
  /**
   * True when the call was priced against a configured model. Set even when the model has no
   * prices (priceInput absent), so reports can tell a deleted model from a Passthrough or
   * unresolved-model record. Absent on records written before 0.6.1.
   */
  modelResolved?: true;
  /** End-user identifier from the OpenAI `user` field — for per-user cost attribution (#96) */
  endUserId?: string;
  /**
   * Router token the call authenticated with. A router usually hands out one
   * token per client, so this narrows a router's traffic down to the caller
   * without asking the client for anything: it is read from the bearer token
   * that was presented, never from the payload.
   */
  tokenId?: string;
  /** User of the token at call time (`RouterToken.userId`); absent when the token had none, never inferred. */
  userId?: string;
  /** Session identifier — groups related calls for cost attribution */
  sessionId?: string;
  /** Arbitrary key-value tags — for cost attribution and filtering */
  tags?: Record<string, string>;
  /** Name of the guardrail rule that triggered on this request, if any (#77) */
  guardrailTriggered?: string;
  /** Guardrail rule that BLOCKED this request (outcome 'blocked'); distinct from guardrailTriggered, which is also set on a non-blocking flag/log pass-through (#77) */
  blockedBy?: string;
  /** PII entity types redacted from this request before forwarding (#76) */
  piiRedacted?: string[];
  /** Something left unread because the router authorises it (RLY-703). Absent: nothing did, or not recorded; never false. */
  forwardedUnread?: ForwardedUnreadReason;
  /**
   * What each optimizer step did to this request (T63). Only steps that changed
   * the prompt are listed, so the field is absent on the vast majority of records.
   */
  optimizers?: OptimizerCallStat[];
  /** What the compactor did to this attempt (context check and compaction). Absent on passthrough and on records written before the compactor. */
  compactor?: CompactorCallStat;
  /** Experiment the call was routed by, when the client used an experiment token (T70). */
  experimentId?: string;
  /** Variant of that experiment the rotation picked. Always set together with `experimentId`. */
  experimentVariantId?: string;
  /** Why the rotation picked that variant (ROUT-1304). Absent on calls recorded before the reason was stored. */
  experimentPick?: ExperimentPickReason;
  /**
   * Set when this call was forwarded through an Orchestrator (RTR-02).
   * `routerId`/`modelId` on this same record always identify the Router
   * (and model) that actually executed the call — never the Orchestrator.
   */
  orchestratorId?: string;
  /** Routing calls only: the reserve model that made the call (1 = first reserve); absent for the main model (ROUT-1118). */
  routingReserve?: number;
  /** Routing calls of the `llm` policy with memory on: where the routing memory stood (ROUT-1301). Absent with memory off and on records written before. */
  routingMemory?: RoutingMemoryStat;
  /** Set when the call was diverted by a passthrough exception rule. Absent otherwise. */
  routedBy?: 'exception';
  /** Call configuration decision applied to this call. Absent when no decision existed. */
  callConfig?: AppliedCallConfig;
  /** Prompt-cache miss caused by a model change in this conversation (ROUT-1108). Absent when the call did not switch model within the cache TTL. */
  cacheSwitch?: CacheSwitchStat;
  /** Set when the model is a subscription model (`isSubscriptionModel` in quota-model.ts): a subscription provider and no price above 0. Absent on pay-per-use calls; on older records it is derived when read (`withBilling`), the file is never rewritten. */
  billing?: 'subscription';
  /** Quota windows the provider reported in the headers of this call. Absent when the call carried none, or the connection is not a subscription. */
  quota?: UsageQuotaReading[];
  /** Set on routing calls only: the kind of policy that made the call (ROUT-1102). */
  purpose?: RoutingPurpose;
  /**
   * The stop value for the answer. The raw provider value on the verbatim Anthropic and OpenAI OAuth lanes (`end_turn`, `tool_use`, `stop`);
   * on the SDK lanes the chat `finish_reason` the adapter produced from it (Anthropic `tool_use` reads `tool_calls`). Absent when the lane has none.
   */
  stopReason?: string;
  /** Number of tool calls in the answer. Absent when the lane does not get it from the provider. */
  toolCalls?: number;
}

/** Per-model aggregate row in the GET /api/usage response (`byModel`). */
export interface UsageByModelEntry {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  /** Cache reads over the model's calls. Null when none of them reported it (ROUT-1135). */
  cachedInputTokens: number | null;
  /** Cache writes. Null when no call reported them. */
  cacheCreationInputTokens: number | null;
  /** Input tokens outside the cache, over the calls that reported cache data. */
  uncachedInputTokens: number | null;
  /** Answered calls with no cache data: the three cache sums leave them out. */
  unknownCacheCalls: number;
  /** Calls whose provider reported no token counts (ROUT-663): the token sums above leave them out, they are not zero. */
  unknownTokenCalls?: number;
  /** USD over the model's calls. Null when none of them has a known cost (ROUT-778): never a fake 0. */
  cost: number | null;
  /** Successful calls included in a subscription (ROUT-1338). Optional like `unknownTokenCalls`: the service always sends both, older fixtures do not. */
  subscriptionCalls?: number;
  /** There are successful calls and all are included in a subscription. */
  subscriptionOnly?: boolean;
  /** Successful calls with no known cost, whatever the cause (RLY-774); absent on an older service. */
  unknownCostCalls?: number;
  /** Successful calls left out of `cost` because their price is unknown (RLY-777); absent on an older service. */
  unpricedCalls?: number;
  errors: number;
  /** `errors` split by HTTP status; `unknown` for failed calls with no recorded status (ROUT-1098). Sums to `errors`. */
  errorsByStatus: Record<string, number>;
  /** Count of outcome === 'success' (for client-side successRate = success/calls). */
  success: number;
  /** Mean latencyMs over records that carry a latency (0 when none). */
  avgLatencyMs: number;
  /** 95th-percentile latencyMs (0 when none). */
  p95LatencyMs: number;
}

/** Result of GET /api/system/permissions — the config-directory permission check (RTR-04). */
export type PermissionCheckStatus = {
  /** True iff any `unsafe` entry has severity 'secret'. Blocks every /api/* route except the exempt ones. */
  blocked: boolean;
  /** True when ROUTERLY_SKIP_PERMISSION_CHECK is set; forces blocked: false and unsafe: []. */
  bypassActive: boolean;
  unsafe: Array<{ file: string; path: string; mode: string; severity: 'secret' | 'general' }>;
};
