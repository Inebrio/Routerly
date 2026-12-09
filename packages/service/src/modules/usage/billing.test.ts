import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { withBilling } from './billing.js';
import type { ModelInstance, ProviderConnection, UsageRecord } from '@routerly/shared';

const instances = [
  { id: 'oauth', connectionId: 'c-oauth' },
  { id: 'copilot', connectionId: 'c-copilot' },
  { id: 'moved', connectionId: 'c-openai' },
  { id: 'lonely', connectionId: 'c-gone' },
  { id: 'local', connectionId: 'c-ollama' },
] as ModelInstance[];
const connections = [
  { id: 'c-oauth', providerId: 'anthropic-oauth' },
  { id: 'c-copilot', providerId: 'github-copilot' },
  { id: 'c-openai', providerId: 'openai' },
  { id: 'c-ollama', providerId: 'ollama' },
] as ProviderConnection[];
const cfg = { instances, connections };
const rec = (over: Partial<UsageRecord>): UsageRecord => ({ id: 'r', routerId: 'p', modelId: 'oauth', cost: 0, ...over }) as UsageRecord;
const one = (r: UsageRecord) => withBilling([r], cfg)[0]!;

describe('withBilling (ROUT-1337)', () => {
  it('drops billing from a record with a price above 0 (cost, input or output price)', () => {
    expect(one(rec({ billing: 'subscription', cost: 0.5 })).billing).toBeUndefined();
    expect(one(rec({ billing: 'subscription', cost: 0, priceInput: 3, priceOutput: 15 })).billing).toBeUndefined();
    expect(one(rec({ billing: 'subscription', cost: 0, priceOutput: 15 })).billing).toBeUndefined();
  });

  it('keeps billing on a record at price 0, cost null included', () => {
    expect(one(rec({ billing: 'subscription', cost: null as never })).billing).toBe('subscription');
    expect(one(rec({ billing: 'subscription', priceInput: 0, priceOutput: 0 })).billing).toBe('subscription');
  });

  it('marks a record with no field when the instance is a subscription one and priced at 0', () => {
    expect(one(rec({ priceInput: 0, priceOutput: 0 })).billing).toBe('subscription');
    expect(one(rec({ priceInput: 0, priceOutput: 0, modelId: 'copilot' })).billing).toBe('subscription');
  });

  it('marks a record with no price only when the model was resolved (Copilot has no price)', () => {
    expect(one(rec({ modelId: 'copilot', cost: null as never, modelResolved: true })).billing).toBe('subscription');
    expect(one(rec({ modelId: 'copilot', cost: null as never })).billing).toBeUndefined();
  });

  it('leaves a priced record, a deleted model, a passthrough call and pay-per-use providers as they are', () => {
    expect(one(rec({ cost: 0.2, priceInput: 3, priceOutput: 15 })).billing).toBeUndefined();
    expect(one(rec({ priceInput: 0, priceOutput: 0, modelId: 'deleted' })).billing).toBeUndefined();
    expect(one(rec({ modelId: 'passthrough', cost: null as never })).billing).toBeUndefined();
    expect(one(rec({ priceInput: 0, priceOutput: 0, modelId: 'local' })).billing).toBeUndefined();
  });

  it('judges a moved instance by its connection today: a non subscription one or none is left alone', () => {
    expect(one(rec({ priceInput: 0, priceOutput: 0, modelId: 'moved' })).billing).toBeUndefined();
    expect(one(rec({ priceInput: 0, priceOutput: 0, modelId: 'lonely' })).billing).toBeUndefined();
  });

  it('never mutates: changed records are copies, the others the same objects, the input array is untouched', () => {
    const changed = rec({ id: 'a', billing: 'subscription', cost: 1 });
    const marked = rec({ id: 'b', priceInput: 0, priceOutput: 0 });
    const same = rec({ id: 'c', modelId: 'local' });
    const input = [changed, marked, same];
    const before = JSON.stringify(input);
    const out = withBilling(input, cfg);
    expect(JSON.stringify(input)).toBe(before);
    expect(out[0]).not.toBe(changed);
    expect(out[1]).not.toBe(marked);
    expect(out[2]).toBe(same);
    expect(out).not.toBe(input);
    expect(createHash('sha256').update(JSON.stringify(input)).digest('hex')).toBe(createHash('sha256').update(before).digest('hex'));
  });
});
