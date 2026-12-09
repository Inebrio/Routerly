/**
 * Generation speed of one call (ROUT-1297): the one formula every surface uses (usage record, trace details,
 * call summary, models leaderboard). Output tokens only (hidden reasoning left out), over the time after the first
 * output chunk.
 * A value that was not measured is a reason, never a number.
 */

/**
 * Why the speed of a call is not available:
 * - `tokens_unknown`: the provider reported no token counts (web providers);
 * - `no_output`: the call did not succeed or produced no output token;
 * - `not_streamed`: the answer came in one response, so there is no generation time after the first token;
 * - `not_measured`: streamed (or unknown) but the lane does not measure the first token;
 * - `single_chunk`: streamed, but the output came in a single chunk: no measurable generation time;
 * - `not_recorded`: a record written before 0.6.2 that did not count its output chunks.
 */
export const SPEED_UNAVAILABLE = ['tokens_unknown', 'no_output', 'not_streamed', 'not_measured', 'single_chunk', 'not_recorded'] as const;
export type SpeedUnavailable = (typeof SPEED_UNAVAILABLE)[number];

export interface CallSpeedInput {
  outputTokens: number;
  /** Reasoning tokens counted in `outputTokens` that the provider did not stream (generated before the first output chunk). */
  hiddenReasoningTokens?: number;
  latencyMs: number;
  /** From the provider call start to the first output chunk; absent when not streamed or not measured. */
  ttftMs?: number;
  /** Output chunks of a streamed answer; absent on records written before 0.6.2. */
  outputChunks?: number;
  /** Whether the client asked for a stream; null/absent when unknown. */
  stream?: boolean | null;
  tokensUnknown?: boolean;
  outcome: string;
}

export function outputTokensPerSec(c: CallSpeedInput): { value: number } | { unavailable: SpeedUnavailable } {
  if (c.tokensUnknown) return { unavailable: 'tokens_unknown' };
  // Hidden reasoning was generated before the first output chunk: it is not part of the time measured after it.
  const streamedTokens = c.outputTokens - (c.hiddenReasoningTokens ?? 0);
  if (c.outcome !== 'success' || streamedTokens <= 0) return { unavailable: 'no_output' };
  if (c.ttftMs === undefined) return { unavailable: c.stream === false ? 'not_streamed' : 'not_measured' };
  if (c.outputChunks !== undefined) {
    if (c.outputChunks < 2 || c.ttftMs >= c.latencyMs) return { unavailable: 'single_chunk' };
  } else {
    // Before 0.6.2 only execute.ts wrote ttftMs, and on non-streamed answers it wrote exactly latencyMs.
    return { unavailable: c.ttftMs >= c.latencyMs ? 'not_streamed' : 'not_recorded' };
  }
  return { value: Math.round((streamedTokens / ((c.latencyMs - c.ttftMs) / 1000)) * 10) / 10 };
}

/**
 * A record's time to first token only when it was streamed. Records before 0.6.2 (no `outputChunks`) stored
 * `ttftMs = latencyMs` on non-streamed answers; a newer record's ttft is always a measure, even at the very end.
 */
export function streamedTtftMs(r: { ttftMs?: number; latencyMs: number; outputChunks?: number }): number | undefined {
  return r.ttftMs !== undefined && (r.outputChunks !== undefined || r.ttftMs < r.latencyMs) ? r.ttftMs : undefined;
}

/**
 * Reasoning tokens of a call (ROUT-1330): a subset of `outputTokens`, never added to it. The provider's own count wins
 * (`provider`); otherwise the output total is split by the share of reasoning in what was received (`estimate`):
 * chunks for a stream (Ollama sends one token per chunk), characters of the returned text for a single response. The
 * total stays the provider's, no token is invented, and the share cannot go over it.
 */
export const REASONING_TOKENS_SOURCES = ['provider', 'estimate'] as const;
export type ReasoningTokensSource = (typeof REASONING_TOKENS_SOURCES)[number];

export function splitReasoningTokens(outputTokens: number, reasoningUnits: number, answerUnits: number): number {
  const total = reasoningUnits + answerUnits;
  if (outputTokens <= 0 || reasoningUnits <= 0 || total <= 0) return 0;
  return Math.min(outputTokens, Math.round((outputTokens * reasoningUnits) / total));
}

export interface ReasoningUsageInput {
  outputTokens: number;
  /** `completion_tokens_details.reasoning_tokens` when the provider reported it (0 included). */
  providerReasoningTokens?: number;
  /** Units (chunks or characters) of reasoning and of answer received. */
  reasoningUnits: number;
  answerUnits: number;
  /** Ollama counts reasoning in its output: no reasoning text means 0, not unknown. */
  zeroWhenAbsent: boolean;
  /** The provider reports no token counts (web providers). */
  tokensUnknown?: boolean;
}

/** `undefined` = not measured: the record carries no field, never an invented 0. */
export function reasoningUsage(i: ReasoningUsageInput): { reasoningTokens: number; reasoningTokensSource: ReasoningTokensSource } | undefined {
  if (i.tokensUnknown) return undefined;
  if (i.providerReasoningTokens !== undefined) return { reasoningTokens: Math.min(i.providerReasoningTokens, Math.max(i.outputTokens, 0)), reasoningTokensSource: 'provider' };
  if (i.reasoningUnits > 0) return { reasoningTokens: splitReasoningTokens(i.outputTokens, i.reasoningUnits, i.answerUnits), reasoningTokensSource: 'estimate' };
  return i.zeroWhenAbsent ? { reasoningTokens: 0, reasoningTokensSource: 'estimate' } : undefined;
}

/** Why the answer's first token time is missing, in the order the summary evaluates them (ROUT-1330). */
export const ANSWER_TTFT_UNAVAILABLE = ['no_output', 'not_streamed', 'no_answer', 'not_measured'] as const;
export type AnswerTtftUnavailable = (typeof ANSWER_TTFT_UNAVAILABLE)[number];
