import { describe, it, expect } from 'vitest';
import { judgeSampling } from './judge-sampling.js';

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
