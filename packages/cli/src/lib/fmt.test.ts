import { describe, it, expect } from 'vitest';
import { fmtUsd, fmtBytes, withoutApiConfirmHint, fmtSubscription, recordSubscription, unknownCostSuffix } from './fmt.js';

describe('fmtUsd', () => {
  it('trims float noise (ROUT-496)', () => expect(fmtUsd(0.1 + 0.2)).toBe('$0.3'));
  it('keeps small per-1K prices', () => expect(fmtUsd(0.000375)).toBe('$0.000375'));
  it('dash when missing', () => expect(fmtUsd(null)).toBe('-'));
  it('fixed digits on request', () => expect(fmtUsd(1, 2)).toBe('$1.00'));
  it('piccolo ma > 0 non diventa $0.000000', () => {
    expect(fmtUsd(1.4e-7, 6)).toBe('<$0.000001');
    expect(fmtUsd(4.9e-7, 6)).toBe('<$0.000001');
    expect(fmtUsd(1e-9)).toBe('<$0.000001');
  });
  it('zero, null e valori normali invariati', () => {
    expect(fmtUsd(0, 6)).toBe('$0.000000');
    expect(fmtUsd(null, 6)).toBe('-');
    expect(fmtUsd(5e-7, 6)).toBe('<$0.000001'); // toFixed(6) dà 0.000000
    expect(fmtUsd(1.5e-6, 6)).toBe('$0.000002');
    expect(fmtUsd(0.5)).toBe('$0.5');
    expect(fmtUsd(0)).toBe('$0');
  });
});

describe('fmtBytes (ROUT-1243)', () => {
  it('zero and small sizes are bytes', () => { expect(fmtBytes(0)).toBe('0 B'); expect(fmtBytes(1023)).toBe('1023 B'); });
  it('steps of 1024 with one decimal', () => {
    expect(fmtBytes(1024)).toBe('1.0 KB');
    expect(fmtBytes(12.4 * 1024 * 1024)).toBe('12.4 MB');
    expect(fmtBytes(3 * 1024 ** 3)).toBe('3.0 GB');
  });
});

describe('fmtBytes matches the service limit (ROUT-1099)', () => {
  it('maxSizeMb 500 = 524,288,000 bytes reads 500 MB; 1,048,318 bytes stay under 1 MB', () => {
    expect(fmtBytes(524_288_000)).toBe('500.0 MB');
    expect(fmtBytes(1_048_318)).toBe('1023.7 KB');
    expect(fmtBytes(1_093_569)).toBe('1.0 MB');
  });
});

describe('withoutApiConfirmHint (ROUT-1099)', () => {
  it('drops the API field hint and keeps the rest', () => {
    expect(withoutApiConfirmHint('Stricter retention. Send confirmDataLoss: true to confirm.')).toBe('Stricter retention.');
    expect(withoutApiConfirmHint('Security off. Send confirmDisableSecurity: true to confirm.')).toBe('Security off.');
    expect(withoutApiConfirmHint('Other message.')).toBe('Other message.');
  });
});

describe('fmtSubscription (ROUT-1147)', () => {
  it('only subscription calls: never $0', () => {
    expect(fmtSubscription(0, { subscriptionCalls: 3, subscriptionOnly: true })).toBe('Included in subscription');
    expect(fmtSubscription(0, { subscriptionCalls: 3, subscriptionOnly: true }, { short: true })).toBe('subscription');
  });
  it('mixed: amount and count, singular and plural', () => {
    expect(fmtSubscription(1.5, { subscriptionCalls: 1 })).toBe('$1.500000 + 1 call included in subscription');
    expect(fmtSubscription(1.5, { subscriptionCalls: 2, subscriptionOnly: false })).toBe('$1.500000 + 2 calls included in subscription');
    expect(fmtSubscription(1.5, { subscriptionCalls: 2 }, { short: true })).toBe('$1.500000 + subscription');
  });
  it('no subscription calls, empty or absent fields: the amount, a free model stays $0', () => {
    expect(fmtSubscription(0, {})).toBe('$0.000000');
    expect(fmtSubscription(0, { subscriptionCalls: 0, subscriptionOnly: true })).toBe('$0.000000');
    expect(fmtSubscription(null, {})).toBe('n/a');
    expect(fmtSubscription(undefined, {})).toBe('n/a');
  });
  it('an unknown cost reads n/a, never $0 (RLY-775)', () => {
    expect(fmtSubscription(null, { subscriptionCalls: 2 })).toBe('n/a + 2 calls included in subscription');
    expect(fmtSubscription(null, { subscriptionCalls: 1, subscriptionOnly: true }, { short: true })).toBe('subscription');
  });
  it('the suffix of a partial amount names the calls left out (RLY-775)', () => {
    expect(unknownCostSuffix(1, 2)).toBe(' (+2 n/a)');
    expect(unknownCostSuffix(null, 2)).toBe('');
    expect(unknownCostSuffix(1, 0)).toBe('');
    expect(unknownCostSuffix(1, undefined)).toBe('');
    expect(unknownCostSuffix(undefined, 3)).toBe('');
  });
  it('a record counts only when it is a successful subscription call', () => {
    expect(recordSubscription({ billing: 'subscription', outcome: 'success' })).toEqual({ subscriptionCalls: 1, subscriptionOnly: true });
    expect(recordSubscription({ billing: 'subscription', outcome: 'error' })).toEqual({});
    expect(recordSubscription({})).toEqual({});
  });
});
