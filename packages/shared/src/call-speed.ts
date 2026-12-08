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
