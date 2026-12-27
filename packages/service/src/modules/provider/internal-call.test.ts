import { describe, it, expect } from 'vitest';
import type { ChatCompletionResponse } from '@routerly/shared';
import { isTruncated, judgeSampling, outputBudget } from './internal-call.js';

describe('judgeSampling', () => {
  it.each([
    [{ id: 'openai/gpt-5-nano' }, { max_tokens: 2000 }],
    [{ id: 'openai/gpt-5.1' }, { max_tokens: 2000 }],
    [{ id: 'openai/o3-mini' }, { max_tokens: 2000 }],
    [{ id: 'openai/gpt-6-sol' }, { max_tokens: 2000 }],
    [{ id: 'openai/gpt-5-chat-latest' }, { max_tokens: 2000, temperature: 0 }],
    [{ id: 'custom-x', upstreamModelId: 'gpt-5-nano' }, { max_tokens: 2000 }],
    [{ id: 'openai/gpt-4o-mini' }, { max_tokens: 2000, temperature: 0 }],
    [{ id: 'gemini/gemini-3.5-flash' }, { max_tokens: 2000, temperature: 0 }],
    [{ id: 'gpt-5-alias', upstreamModelId: 'gpt-4o-mini' }, { max_tokens: 2000, temperature: 0 }],
  ])('%j', (m, out) => expect(judgeSampling(m)).toEqual(out));
});

describe('outputBudget', () => {
  it('adds the reasoning headroom to the answer, with no model name involved', () => {
    expect(outputBudget(40)).toBe(2040);
    expect(outputBudget(8000)).toBe(10000);
  });
});

describe('isTruncated', () => {
  const reply = (finish_reason: string | null) => ({ choices: [{ finish_reason }] }) as unknown as ChatCompletionResponse;
  it('is true only for an answer stopped at the output cap', () => {
    expect(isTruncated(reply('length'))).toBe(true);
    expect(isTruncated(reply('stop'))).toBe(false);
    expect(isTruncated(reply(null))).toBe(false);
    expect(isTruncated({} as ChatCompletionResponse)).toBe(false);
  });
});
