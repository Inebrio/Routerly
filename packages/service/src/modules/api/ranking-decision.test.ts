import { describe, it, expect, vi } from 'vitest';

vi.mock('../provider/list-effective.js', () => ({
  listEffectiveModelsIncludingDisabled: vi.fn(async () => [
    { id: 'jev', capabilities: { decision: true } },
    { id: 'jev2', capabilities: { decision: true } },
    { id: 'gpt' },
  ]),
}));

import { rankingDecisionError } from './ranking-decision.js';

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
});
