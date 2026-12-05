import { describe, it, expect } from 'vitest';
import type { RouterModelRef } from '@routerly/shared';
import { mergeRouterModelRows } from './router-model-rows.js';

describe('mergeRouterModelRows (ROUT-1116)', () => {
  it('keeps the stored fields of a row the body names, in the body order', () => {
    const stored: RouterModelRef[] = [
      { modelId: 'a', enabled: false, limitsMode: 'extend', prompt: 'old' },
      { modelId: 'b', limits: [] },
    ];
    expect(mergeRouterModelRows([{ modelId: 'b' }, { modelId: 'a' }], stored)).toEqual([
      { modelId: 'b', limits: [] },
      { modelId: 'a', enabled: false, limitsMode: 'extend' },
    ]);
  });

  it('takes the prompt from the body and drops it when absent', () => {
    const stored: RouterModelRef[] = [{ modelId: 'a', prompt: 'old' }, { modelId: 'b', prompt: 'kept?' }];
    expect(mergeRouterModelRows([{ modelId: 'a', prompt: 'new' }, { modelId: 'b' }], stored)).toEqual([
      { modelId: 'a', prompt: 'new' },
      { modelId: 'b' },
    ]);
  });

  it('consumes stored rows of a repeated model in order of occurrence', () => {
    const stored: RouterModelRef[] = [{ modelId: 'a', enabled: false }, { modelId: 'a', enabled: true }];
    expect(mergeRouterModelRows([{ modelId: 'a' }, { modelId: 'a' }], stored)).toEqual([
      { modelId: 'a', enabled: false },
      { modelId: 'a', enabled: true },
    ]);
  });

  it('a model added by the body starts without fields, and a dropped row is gone', () => {
    const stored: RouterModelRef[] = [{ modelId: 'gone', enabled: false }];
    expect(mergeRouterModelRows([{ modelId: 'new' }], stored)).toEqual([{ modelId: 'new' }]);
  });

  it('keeps the pass-through sentinel row with its fields', () => {
    const stored: RouterModelRef[] = [{ modelId: 'a' }, { modelId: '__passthrough__', enabled: true }];
    expect(mergeRouterModelRows([{ modelId: '__passthrough__' }, { modelId: 'a' }], stored)).toEqual([
      { modelId: '__passthrough__', enabled: true },
      { modelId: 'a' },
    ]);
  });

  it('returns an empty list for an empty body', () => {
    expect(mergeRouterModelRows([], [{ modelId: 'a' }])).toEqual([]);
  });
});
