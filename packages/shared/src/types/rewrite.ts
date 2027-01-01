/**
 * Response rewrite contract (ROUT-562).
 *
 * An optional, per-router postprocessor that rewrites the final text answer with a model that does not
 * watermark, to attenuate statistical watermarks (SynthID-Text and the like). It never claims the
 * watermark is gone: without an official detector the verification is `unavailable`.
 * Shared holds only wire/config types and constants; the runtime lives in the service.
 */

/** Version of the transformation (prompt + eligibility rules). A future response cache keys on it plus the backend. */
export const REWRITE_VERSION = 2;

/** Backends a rewrite can use. `llm`: a chat model already configured in Routerly (local/Ollama or an OpenAI-compatible connection). */
export const REWRITE_BACKENDS = ['llm'] as const;
export type RewriteBackendId = (typeof REWRITE_BACKENDS)[number];

export const REWRITE_INTENSITIES = ['light', 'medium', 'strong'] as const;
export type RewriteIntensity = (typeof REWRITE_INTENSITIES)[number];

export interface RewriteConfig {
  /** Off by default: an absent or disabled rewrite makes no extra call and leaves the response untouched. */
  enabled: boolean;
  /** Default `llm`. */
  backend?: RewriteBackendId;
  /** Chat model that rewrites. Required when enabled, must exist in the models. Pick one whose serving adds no watermark. */
  modelId?: string;
  /** Reserve models, tried in this order when the main one is unavailable, too slow, or returns nothing (same name and logic as the routing policies, ROUT-865). */
  fallbackModelIds?: string[];
  /** How far the text may move from the original. Default `light`. */
  intensity?: RewriteIntensity;
  /** Time allowed to the backend call, in ms. Default 30000. */
  timeoutMs?: number;
  /** Texts longer than this many characters are not rewritten (`input-too-long`). Default 20000. */
  maxInputChars?: number;
  /** A rewrite longer than this many characters is discarded (`output-too-long`). Default 30000. */
  maxOutputChars?: number;
  /** Ceiling on the extra cost of one rewrite, in USD; a call that cannot fit is skipped (`cost-cap`). Absent = no ceiling. */
  maxExtraCostUsd?: number;
  /** Streaming: characters collected before the rewrite; more ends in the original, delivered (`stream-limit`). Default 20000. */
  streamBufferMaxChars?: number;
  /** Streaming: milliseconds allowed to collect the upstream stream; past it the original is delivered (`stream-timeout`). Default 60000. */
  streamBufferTimeoutMs?: number;
}

export const REWRITE_DEFAULTS = {
  backend: 'llm' as RewriteBackendId,
  intensity: 'light' as RewriteIntensity,
  timeoutMs: 30_000,
  maxInputChars: 20_000,
  maxOutputChars: 30_000,
  streamBufferMaxChars: 20_000,
  streamBufferTimeoutMs: 60_000,
} as const;

/** Why a response was not rewritten. One stable code per case, shown in the trace and the docs. */
export const REWRITE_SKIP_REASONS = [
  'passthrough', 'blocked', 'upstream-error', 'refusal', 'tool-call', 'structured-output', 'multimodal',
  'multiple-choices', 'code', 'quotes', 'empty', 'input-too-long', 'cost-cap', 'stream-limit', 'stream-timeout',
] as const;
/** Why a rewrite was dropped and the original delivered. */
export const REWRITE_FALLBACK_REASONS = [
  'timeout', 'backend-unavailable', 'backend-error', 'empty-result', 'truncated-result', 'invalid-result', 'protected-values-lost', 'output-too-long', 'blocked-by-guardrail',
] as const;
export type RewriteSkipReason = (typeof REWRITE_SKIP_REASONS)[number];
export type RewriteFallbackReason = (typeof REWRITE_FALLBACK_REASONS)[number];
