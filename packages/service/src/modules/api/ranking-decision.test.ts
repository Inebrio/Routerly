import { describe, it, expect, vi } from 'vitest';

vi.mock('../provider/list-effective.js', () => ({
  listEffectiveModelsIncludingDisabled: vi.fn(async () => [
    { id: 'jev', capabilities: { decision: true } },
    { id: 'jev2', capabilities: { decision: true } },
    { id: 'gpt' },
  ]),
}));

import { rankingDecisionError, rankingDecisionSchema } from './ranking-decision.js';

describe('rankingDecisionError (ROUT-299)', () => {
  it('other algorithms need nothing', async () => {
    expect(await rankingDecisionError('default', undefined)).toBeUndefined();
    expect(await rankingDecisionError(undefined, undefined)).toBeUndefined();
  });
  it('decision-model without a model is rejected', async () => {
    expect(await rankingDecisionError('decision-model', undefined)).toMatch(/required/);
  });
  it('accepts decision models with reserves', async () => {
    expect(await rankingDecisionError('decision-model', { model: 'jev', fallbackModelIds: ['jev2'] })).toBeUndefined();
  });
  it('rejects a chat model, an unknown model and repeats', async () => {
    expect(await rankingDecisionError('decision-model', { model: 'gpt' })).toMatch(/not a decision model/);
    expect(await rankingDecisionError('decision-model', { model: 'nope' })).toMatch(/not found/);
    expect(await rankingDecisionError('decision-model', { model: 'jev', fallbackModelIds: ['jev'] })).toMatch(/differ/);
  });
  it('minConfidence is a number between 0 and 1', () => {
    expect(rankingDecisionSchema.safeParse({ model: 'jev', minConfidence: 0.3 }).success).toBe(true);
    expect(rankingDecisionSchema.safeParse({ model: 'jev', minConfidence: 1.5 }).success).toBe(false);
    expect(rankingDecisionSchema.safeParse({ model: 'jev', minConfidence: -0.1 }).success).toBe(false);
  });
});
