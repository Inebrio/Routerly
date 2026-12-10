import { describe, expect, it } from 'vitest';
import { outputTokensPerSec, streamedTtftMs, splitReasoningTokens, reasoningUsage } from './call-speed.js';
import { reasoningTextOf } from './response-assembly.js';

const ok = { outcome: 'success', tokensUnknown: false } as const;

describe('outputTokensPerSec', () => {
  it('streaming: output tokens over the time after the first output chunk', () => {
    expect(outputTokensPerSec({ ...ok, outputTokens: 192, latencyMs: 4000, ttftMs: 1000, outputChunks: 40, stream: true }))
      .toEqual({ value: 64 });
  });

  it('rounds to one decimal', () => {
    expect(outputTokensPerSec({ ...ok, outputTokens: 100, latencyMs: 4000, ttftMs: 1000, outputChunks: 10 }))
      .toEqual({ value: 33.3 });
  });

  it('new non-streamed call (no ttft, stream false): not_streamed', () => {
    expect(outputTokensPerSec({ ...ok, outputTokens: 192, latencyMs: 2028, stream: false }))
      .toEqual({ unavailable: 'not_streamed' });
  });

  it('case of 02/12 (115074 in / 192 out, 2028 ms, not streamed) is not_streamed, never 56837', () => {
    const r = outputTokensPerSec({ ...ok, outputTokens: 192, latencyMs: 2028, stream: false });
    expect(r).toEqual({ unavailable: 'not_streamed' });
    expect('value' in r).toBe(false);
  });

  it('old non-streamed record (ttft = latency, no outputChunks): not_streamed', () => {
    expect(outputTokensPerSec({ ...ok, outputTokens: 192, latencyMs: 2028, ttftMs: 2028 }))
      .toEqual({ unavailable: 'not_streamed' });
  });

  it('old record with ttft greater than latency: not_streamed', () => {
    expect(outputTokensPerSec({ ...ok, outputTokens: 192, latencyMs: 2028, ttftMs: 2100 }))
      .toEqual({ unavailable: 'not_streamed' });
  });

  it('old streamed record (ttft < latency, no outputChunks): not_recorded, never a recomputed speed', () => {
    expect(outputTokensPerSec({ ...ok, outputTokens: 192, latencyMs: 2000, ttftMs: 1990 }))
      .toEqual({ unavailable: 'not_recorded' });
  });

  it('streamed in a single output chunk: single_chunk', () => {
    expect(outputTokensPerSec({ ...ok, outputTokens: 192, latencyMs: 2000, ttftMs: 1990, outputChunks: 1, stream: true }))
      .toEqual({ unavailable: 'single_chunk' });
  });

  it('streamed, ttft equal to latency with several chunks: single_chunk', () => {
    expect(outputTokensPerSec({ ...ok, outputTokens: 192, latencyMs: 2000, ttftMs: 2000, outputChunks: 3, stream: true }))
      .toEqual({ unavailable: 'single_chunk' });
  });

  it('lane that does not measure the first token (no ttft, stream unknown): not_measured', () => {
    expect(outputTokensPerSec({ ...ok, outputTokens: 192, latencyMs: 2000, stream: null }))
      .toEqual({ unavailable: 'not_measured' });
    expect(outputTokensPerSec({ ...ok, outputTokens: 192, latencyMs: 2000, stream: true }))
      .toEqual({ unavailable: 'not_measured' });
  });

  it('web provider without token counts: tokens_unknown (before any other check)', () => {
    expect(outputTokensPerSec({ outcome: 'success', tokensUnknown: true, outputTokens: 0, latencyMs: 2000, ttftMs: 100, outputChunks: 9 }))
      .toEqual({ unavailable: 'tokens_unknown' });
  });

  it.each(['error', 'blocked', 'timeout'])('outcome %s: no_output', (outcome) => {
    expect(outputTokensPerSec({ outcome, outputTokens: 50, latencyMs: 2000, ttftMs: 100, outputChunks: 9 }))
      .toEqual({ unavailable: 'no_output' });
  });

  it('zero output tokens: no_output', () => {
    expect(outputTokensPerSec({ ...ok, outputTokens: 0, latencyMs: 2000, ttftMs: 100, outputChunks: 2 }))
      .toEqual({ unavailable: 'no_output' });
  });

  it('hidden reasoning (OpenAI reasoning_tokens not streamed) is left out: they were generated before the first output chunk', () => {
    // gpt-5-nano seen on 08/12: 218 output tokens of which 192 hidden reasoning, 9 chunks in the last 82 ms.
    expect(outputTokensPerSec({ ...ok, outputTokens: 218, hiddenReasoningTokens: 192, latencyMs: 2804, ttftMs: 2722, outputChunks: 9 }))
      .toEqual({ value: 317.1 });
  });

  it('only hidden reasoning and nothing visible counted: no_output', () => {
    expect(outputTokensPerSec({ ...ok, outputTokens: 192, hiddenReasoningTokens: 192, latencyMs: 2804, ttftMs: 2722, outputChunks: 2 }))
      .toEqual({ unavailable: 'no_output' });
  });

  it('never counts input tokens', () => {
    const r = outputTokensPerSec({ ...ok, outputTokens: 10, latencyMs: 2000, ttftMs: 1000, outputChunks: 5 });
    expect(r).toEqual({ value: 10 });
  });
});

describe('streamedTtftMs', () => {
  it('keeps a ttft below the latency', () => expect(streamedTtftMs({ ttftMs: 300, latencyMs: 2000 })).toBe(300));
  it('drops a ttft equal to the latency (old non-streamed record)', () => expect(streamedTtftMs({ ttftMs: 2000, latencyMs: 2000 })).toBeUndefined());
  it('drops a ttft above the latency', () => expect(streamedTtftMs({ ttftMs: 2100, latencyMs: 2000 })).toBeUndefined());
  it('absent stays absent', () => expect(streamedTtftMs({ latencyMs: 2000 })).toBeUndefined());
  it('keeps a measured ttft equal to the latency on a new streamed record (output chunks counted)', () =>
    expect(streamedTtftMs({ ttftMs: 2000, latencyMs: 2000, outputChunks: 1 })).toBe(2000));
});

describe('reasoning usage (ROUT-1330)', () => {
  it('splits the provider output total by the share of reasoning, never over it', () => {
    expect(splitReasoningTokens(100, 3, 1)).toBe(75);
    expect(splitReasoningTokens(10, 5, 5)).toBe(5);
    expect(splitReasoningTokens(0, 5, 5)).toBe(0);
    expect(splitReasoningTokens(10, 0, 5)).toBe(0);
    expect(splitReasoningTokens(10, 0, 0)).toBe(0);
    expect(splitReasoningTokens(2, 9, 0)).toBe(2);
  });
  const base = { outputTokens: 100, reasoningUnits: 0, answerUnits: 0, zeroWhenAbsent: false };
  it('provider count wins, capped at the output total', () => {
    expect(reasoningUsage({ ...base, providerReasoningTokens: 40, reasoningUnits: 3, answerUnits: 1 })).toEqual({ reasoningTokens: 40, reasoningTokensSource: 'provider' });
    expect(reasoningUsage({ ...base, providerReasoningTokens: 400 })).toEqual({ reasoningTokens: 100, reasoningTokensSource: 'provider' });
    expect(reasoningUsage({ ...base, providerReasoningTokens: 0 })).toEqual({ reasoningTokens: 0, reasoningTokensSource: 'provider' });
  });
  it('estimates from received units; 0 for Ollama without reasoning text; absent otherwise', () => {
    expect(reasoningUsage({ ...base, reasoningUnits: 1, answerUnits: 3 })).toEqual({ reasoningTokens: 25, reasoningTokensSource: 'estimate' });
    expect(reasoningUsage({ ...base, zeroWhenAbsent: true })).toEqual({ reasoningTokens: 0, reasoningTokensSource: 'estimate' });
    expect(reasoningUsage(base)).toBeUndefined();
    expect(reasoningUsage({ ...base, zeroWhenAbsent: true, tokensUnknown: true, providerReasoningTokens: 5 })).toBeUndefined();
  });
  it('a chunk of 3 reasoning tokens against 1 answer token stays within the total', () => {
    const r = reasoningUsage({ ...base, outputTokens: 8, reasoningUnits: 2, answerUnits: 2 });
    expect(r?.reasoningTokens).toBeLessThanOrEqual(8);
    expect(r?.reasoningTokensSource).toBe('estimate');
  });
});

it('reasoningTextOf reads thinking, reasoning and reasoning_content', () => {
  expect(reasoningTextOf({ thinking: 'a' })).toBe('a');
  expect(reasoningTextOf({ reasoning: 'b' })).toBe('b');
  expect(reasoningTextOf({ reasoning_content: 'c', content: 'x' })).toBe('c');
  expect(reasoningTextOf({ content: 'x' })).toBe('');
  expect(reasoningTextOf(undefined)).toBe('');
});
