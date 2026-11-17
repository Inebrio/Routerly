import { describe, it, expect } from 'vitest';
import { judgeSampling } from './judge-sampling.js';

describe('judgeSampling', () => {
  it.each([
    [{ id: 'openai/gpt-5-nano' }, {}],
    [{ id: 'openai/gpt-5.1' }, {}],
    [{ id: 'openai/o3-mini' }, {}],
    [{ id: 'custom-x', upstreamModelId: 'gpt-5-nano' }, {}],
    [{ id: 'openai/gpt-4o-mini' }, { temperature: 0 }],
    [{ id: 'gpt-4.1-nano' }, { temperature: 0 }],
    [{ id: 'gpt-5-alias', upstreamModelId: 'gpt-4o-mini' }, { temperature: 0 }],
  ])('%j', (m, out) => expect(judgeSampling(m)).toEqual(out));
});
