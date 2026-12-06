import { describe, it, expect, vi } from 'vitest';
import type { RouterConfig } from '@routerly/shared';

vi.mock('../config/loader.js', () => ({
  readConfig: vi.fn(async () => [
    { id: 'sub', providerId: 'anthropic-oauth', label: 's', credentials: {}, enabled: true },
    { id: 'api', providerId: 'anthropic', label: 'a', credentials: {}, enabled: true },
  ]),
}));

import { quotaChoiceEntry, type QuotaChoiceInput } from './quota-choice.js';

const candidate = (id: string, connectionId?: string) => ({ model: { id, ...(connectionId ? { connectionId } : {}) } }) as never;
const base: QuotaChoiceInput = {
  router: { id: 'r', quotaLastResort: true } as RouterConfig,
  chosen: 'claude', candidates: [candidate('claude', 'sub'), candidate('api', 'api')], namedIds: [],
};

describe('quotaChoiceEntry (ROUT-1049)', () => {
  it.each([
    ['requested', { namedIds: ['claude'], pinnedModel: 'claude' }],
    ['tool-loop', { pinnedModel: 'claude' }],
    ['only-candidate', { candidates: [candidate('claude', 'sub')] }],
    ['no-alternative', {}],
    ['ranked', { router: { id: 'r' } as RouterConfig }],
  ])('cause %s', async (cause, over) => {
    expect((await quotaChoiceEntry({ ...base, ...over }))?.details).toEqual({ model: 'claude', connection: 'sub', reason: 'subscription', cause });
  });

  it.each([
    ['a pay-per-use model', { chosen: 'api' }],
    ['a model without a connection', { candidates: [candidate('claude')] }],
    ['a model whose connection is gone', { candidates: [candidate('claude', 'deleted')] }],
    ['no chosen model', { chosen: undefined }],
  ])('says nothing for %s', async (_n, over) => {
    expect(await quotaChoiceEntry({ ...base, ...over })).toBeNull();
  });
});
