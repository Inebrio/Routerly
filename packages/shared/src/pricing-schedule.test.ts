import { describe, it, expect } from 'vitest';
import { activeWindow, currentPrice, nextPriceChange, validatePricingSchedule, windowLabel, isUsableTier } from './pricing-schedule.js';
import type { PriceWindow, TokenCost } from './types/config.js';

const at = (iso: string) => new Date(iso);
const win = (w: Partial<PriceWindow>): PriceWindow => ({ from: '00:00', to: '24:00', timezone: 'UTC', inputPerMillion: 0.5, outputPerMillion: 1, ...w });
const cost = (pricingSchedule: PriceWindow[], extra: Partial<TokenCost> = {}): TokenCost => ({ inputPerMillion: 1, outputPerMillion: 2, pricingSchedule, ...extra });

// DeepSeek off-peak as published: Mon-Fri 00:00-01:00, 04:00-06:00, 10:00-24:00; whole weekend (UTC).
const weekdays: PriceWindow['days'] = ['mon', 'tue', 'wed', 'thu', 'fri'];
const deepseek = cost([
  win({ label: 'off-peak night', days: weekdays, from: '00:00', to: '01:00' }),
  win({ label: 'off-peak early', days: weekdays, from: '04:00', to: '06:00' }),
  win({ label: 'off-peak day', days: weekdays, from: '10:00', to: '24:00' }),
  win({ label: 'off-peak weekend', days: ['sat', 'sun'], from: '00:00', to: '24:00' }),
]);

describe('activeWindow', () => {
  it('includes from and excludes to, also across midnight', () => {
    const c = cost([win({ from: '16:30', to: '00:30' })]);
    expect(activeWindow(c, at('2026-12-07T16:30:00Z'))?.index).toBe(0);
    expect(activeWindow(c, at('2026-12-07T16:29:59Z'))).toBeNull();
    expect(activeWindow(c, at('2026-12-08T00:29:00Z'))?.index).toBe(0);
    expect(activeWindow(c, at('2026-12-08T00:30:00Z'))).toBeNull();
  });

  it('reads days as the day the window starts on', () => {
    const c = cost([win({ days: ['fri'], from: '22:00', to: '02:00' })]);
    expect(activeWindow(c, at('2026-12-12T00:10:00Z'))?.index).toBe(0); // Sat 00:10, started Fri
    expect(activeWindow(c, at('2026-12-13T00:10:00Z'))).toBeNull(); // Sun 00:10, Sat not listed
    expect(activeWindow(c, at('2026-12-11T21:59:00Z'))).toBeNull();
  });

  it('00:00-24:00 covers the whole day', () => {
    const c = cost([win({ days: ['mon'], from: '00:00', to: '24:00' })]);
    expect(activeWindow(c, at('2026-12-07T00:00:00Z'))).not.toBeNull();
    expect(activeWindow(c, at('2026-12-07T23:59:59Z'))).not.toBeNull();
    expect(activeWindow(c, at('2026-12-08T00:00:00Z'))).toBeNull();
  });

  it('matches the DeepSeek off-peak schedule', () => {
    expect(activeWindow(deepseek, at('2026-12-07T02:00:00Z'))).toBeNull(); // Mon 02:00
    expect(activeWindow(deepseek, at('2026-12-07T05:00:00Z'))?.window.label).toBe('off-peak early');
    expect(activeWindow(deepseek, at('2026-12-12T02:00:00Z'))?.window.label).toBe('off-peak weekend');
  });

  it('reads the local time of a non-UTC timezone', () => {
    const c = cost([win({ timezone: 'Europe/Rome', from: '23:00', to: '24:00' })]);
    expect(activeWindow(c, at('2026-12-07T22:00:00Z'))?.index).toBe(0); // 23:00 in Rome (winter, +1)
    expect(activeWindow(c, at('2026-12-07T21:59:00Z'))).toBeNull();
    expect(activeWindow(c, at('2026-07-07T21:00:00Z'))?.index).toBe(0); // 23:00 in Rome (summer, +2)
  });

  it('skips a non-existent local hour and counts a repeated one twice (DST)', () => {
    const spring = cost([win({ timezone: 'America/New_York', from: '02:30', to: '04:00' })]);
    expect(activeWindow(spring, at('2026-03-08T06:59:00Z'))).toBeNull(); // 01:59 EST
    expect(activeWindow(spring, at('2026-03-08T07:00:00Z'))?.index).toBe(0); // 03:00 EDT
    const fall = cost([win({ timezone: 'America/New_York', from: '01:00', to: '01:30' })]);
    expect(activeWindow(fall, at('2026-11-01T05:10:00Z'))?.index).toBe(0); // 01:10 EDT
    expect(activeWindow(fall, at('2026-11-01T05:40:00Z'))).toBeNull(); // 01:40 EDT
    expect(activeWindow(fall, at('2026-11-01T06:10:00Z'))?.index).toBe(0); // 01:10 EST
  });

  it('ignores the whole schedule when it is invalid', () => {
    const c = cost([win({ from: '10:00', to: '12:00' }), win({ from: '11:00', to: '13:00' })]);
    expect(activeWindow(c, at('2026-12-07T10:30:00Z'))).toBeNull();
    expect(activeWindow({ inputPerMillion: 1, outputPerMillion: 1 }, at('2026-12-07T10:30:00Z'))).toBeNull();
  });
});

describe('nextPriceChange', () => {
  it('finds the next boundary where the applied price changes', () => {
    expect(nextPriceChange(deepseek, at('2026-12-07T00:30:00Z'))?.toISOString()).toBe('2026-12-07T01:00:00.000Z');
    // Fri 10:00-24:00, Sat and Sun whole day share the price: next change is Mon 01:00
    expect(nextPriceChange(deepseek, at('2026-12-11T23:00:00Z'))?.toISOString()).toBe('2026-12-14T01:00:00.000Z');
  });

  it('counts contiguous windows with different prices as a change', () => {
    const c = cost([win({ from: '10:00', to: '12:00' }), win({ from: '12:00', to: '14:00', inputPerMillion: 0.25 })]);
    expect(nextPriceChange(c, at('2026-12-07T11:00:00Z'))?.toISOString()).toBe('2026-12-07T12:00:00.000Z');
  });

  it('is null without windows or without any change', () => {
    expect(nextPriceChange({ inputPerMillion: 1, outputPerMillion: 1 }, at('2026-12-07T11:00:00Z'))).toBeNull();
    expect(nextPriceChange(cost([win({})]), at('2026-12-07T11:00:00Z'))).toBeNull();
  });

  it('lands on the first real instant after a skipped hour', () => {
    const c = cost([win({ timezone: 'America/New_York', from: '02:30', to: '04:00' })]);
    expect(nextPriceChange(c, at('2026-03-08T06:00:00Z'))?.toISOString()).toBe('2026-03-08T07:00:00.000Z');
  });

  it('returns both occurrences of a repeated hour', () => {
    const c = cost([win({ timezone: 'America/New_York', from: '01:00', to: '01:30' })]);
    expect(nextPriceChange(c, at('2026-11-01T04:59:00Z'))?.toISOString()).toBe('2026-11-01T05:00:00.000Z');
    expect(nextPriceChange(c, at('2026-11-01T05:10:00Z'))?.toISOString()).toBe('2026-11-01T05:30:00.000Z');
    expect(nextPriceChange(c, at('2026-11-01T05:40:00Z'))?.toISOString()).toBe('2026-11-01T06:00:00.000Z');
    expect(nextPriceChange(c, at('2026-11-01T06:10:00Z'))?.toISOString()).toBe('2026-11-01T06:30:00.000Z');
  });
});

describe('windowLabel', () => {
  it('uses the label or describes the window', () => {
    expect(windowLabel(win({ label: 'off-peak' }))).toBe('off-peak');
    expect(windowLabel(win({ from: '16:30', to: '00:30' }))).toBe('16:30-00:30 UTC');
    expect(windowLabel(win({ days: ['sat', 'sun'], timezone: 'Asia/Shanghai' }))).toBe('sat,sun 00:00-24:00 Asia/Shanghai');
  });
});

describe('validatePricingSchedule', () => {
  const paths = (c: unknown) => validatePricingSchedule(c as TokenCost).map((i) => `${i.code} ${i.path}`);

  it('accepts no schedule, an empty one and a valid one', () => {
    expect(paths({ inputPerMillion: 1, outputPerMillion: 2 })).toEqual([]);
    expect(paths(cost([]))).toEqual([]);
    expect(paths(deepseek)).toEqual([]);
    expect(paths(cost([win({ from: '22:00', to: '24:00' }), win({ from: '00:00', to: '01:00' })]))).toEqual([]);
  });

  it('rejects malformed times and from == to', () => {
    expect(paths(cost([win({ from: '10:00', to: '10:00' })]))).toEqual(['validation_failed cost.pricingSchedule[0].to']);
    expect(paths(cost([win({ from: '24:00', to: '10:00' })]))).toEqual(['validation_failed cost.pricingSchedule[0].from']);
    expect(paths(cost([win({ from: '10:00', to: '25:00' })]))).toEqual(['validation_failed cost.pricingSchedule[0].to']);
    expect(paths(cost([win({ from: '9:00', to: '10:00' })]))).toEqual(['validation_failed cost.pricingSchedule[0].from']);
  });

  it('rejects an unknown timezone and mixed timezones', () => {
    expect(paths(cost([win({ timezone: 'Mars/Base' })]))).toEqual(['validation_failed cost.pricingSchedule[0].timezone']);
    expect(paths(cost([win({ from: '00:00', to: '01:00' }), win({ from: '02:00', to: '03:00', timezone: 'Europe/Rome' })])))
      .toEqual(['validation_failed cost.pricingSchedule[1].timezone']);
  });

  it('rejects empty, unknown or duplicated days', () => {
    expect(paths(cost([win({ days: [] })]))).toEqual(['validation_failed cost.pricingSchedule[0].days']);
    expect(paths(cost([win({ days: ['mon', 'mon'] })]))).toEqual(['validation_failed cost.pricingSchedule[0].days']);
    expect(paths(cost([win({ days: ['xyz' as 'mon'] })]))).toEqual(['validation_failed cost.pricingSchedule[0].days']);
  });

  it('rejects negative or missing prices', () => {
    expect(paths(cost([win({ inputPerMillion: -1 })]))).toEqual(['validation_failed cost.pricingSchedule[0].inputPerMillion']);
    expect(paths(cost([{ from: '00:00', to: '01:00', timezone: 'UTC' } as PriceWindow]))).toEqual([
      'validation_failed cost.pricingSchedule[0].inputPerMillion', 'validation_failed cost.pricingSchedule[0].outputPerMillion',
    ]);
  });

  it('rejects overlapping windows, also across midnight', () => {
    expect(paths(cost([win({ from: '10:00', to: '12:00' }), win({ from: '11:00', to: '13:00' })])))
      .toEqual(['validation_failed cost.pricingSchedule[1]']);
    expect(paths(cost([win({ days: ['fri'], from: '22:00', to: '02:00' }), win({ days: ['sat'], from: '01:00', to: '03:00' })])))
      .toEqual(['validation_failed cost.pricingSchedule[1]']);
    expect(paths(cost([win({ days: ['sun'], from: '22:00', to: '02:00' }), win({ days: ['mon'], from: '01:00', to: '03:00' })])))
      .toEqual(['validation_failed cost.pricingSchedule[1]']);
  });

  it('requires the base price', () => {
    expect(paths({ pricingSchedule: [win({})] })).toEqual(['validation_failed cost.pricingSchedule']);
  });

  it('requires window tiers when the model has tiers, and checks them', () => {
    const tier = { metric: 'context_tokens', above: 100_000, inputPerMillion: 2, outputPerMillion: 4 };
    const issues = validatePricingSchedule(cost([win({ label: 'night', from: '00:00', to: '01:00' }), win({ label: 'off-peak', from: '02:00', to: '03:00' })], { pricingTiers: [tier] }));
    expect(issues.map((i) => i.code)).toEqual(['pricing_window_tiers_required', 'pricing_window_tiers_required']);
    expect(issues[1]).toEqual({
      code: 'pricing_window_tiers_required',
      path: 'cost.pricingSchedule[1].pricingTiers',
      message: 'Price window 2 ("off-peak") needs its own pricingTiers because the model has pricing tiers',
    });
    expect(paths(cost([win({ pricingTiers: [tier] })], { pricingTiers: [tier] }))).toEqual([]);
    expect(paths(cost([win({ pricingTiers: [tier] })]))).toEqual([]);
    expect(paths(cost([win({ pricingTiers: [tier, { ...tier }] })]))).toEqual(['validation_failed cost.pricingSchedule[0].pricingTiers[1]']);
    expect(paths(cost([win({ pricingTiers: [{ ...tier, above: 0 }] })]))).toEqual(['validation_failed cost.pricingSchedule[0].pricingTiers[0]']);
    expect(paths(cost([win({ pricingTiers: [{ ...tier, metric: 'x' }] })]))).toEqual(['validation_failed cost.pricingSchedule[0].pricingTiers[0]']);
  });

  it('rejects a schedule that is not a list of objects', () => {
    expect(paths(cost('x' as unknown as PriceWindow[]))).toEqual(['validation_failed cost.pricingSchedule']);
    expect(paths(cost([null as unknown as PriceWindow]))).toEqual(['validation_failed cost.pricingSchedule[0]']);
  });
});

describe('isUsableTier', () => {
  it('needs context tokens and finite prices', () => {
    expect(isUsableTier({ metric: 'context_tokens', above: 1, inputPerMillion: 1, outputPerMillion: 1 })).toBe(true);
    expect(isUsableTier({ metric: 'x', above: 1, inputPerMillion: 1, outputPerMillion: 1 })).toBe(false);
  });
});

describe('currentPrice next (ROUT-1328)', () => {
  it('returns the price applied from the next change: window then base price', () => {
    const c = currentPrice(deepseek, at('2026-12-07T00:30:00Z')) as { window: string; nextChangeAt: string; next: Record<string, unknown> };
    expect(c.window).toBe('off-peak night');
    expect(c.next).toEqual({ at: '2026-12-07T01:00:00.000Z', inputPerMillion: 1, outputPerMillion: 2 });
    const d = currentPrice(deepseek, at('2026-12-07T03:00:00Z')) as { next: Record<string, unknown> };
    expect(d.next).toMatchObject({ at: '2026-12-07T04:00:00.000Z', inputPerMillion: 0.5, window: 'off-peak early' });
  });
  it('carries the cache read price in force now and from the next change', () => {
    const c = cost([win({ label: 'night', from: '00:00', to: '01:00', cachePerMillion: 0.003 })], { cachePerMillion: 0.006 });
    expect(currentPrice(c, at('2026-12-07T00:30:00Z'))).toMatchObject({ cachePerMillion: 0.003, next: { at: '2026-12-07T01:00:00.000Z', cachePerMillion: 0.006 } });
    expect(currentPrice(c, at('2026-12-07T12:00:00Z'))).toMatchObject({ cachePerMillion: 0.006, next: { cachePerMillion: 0.003, window: 'night' } });
    expect(currentPrice({ inputPerMillion: 1, outputPerMillion: 2 }, at('2026-12-07T12:00:00Z'))).not.toHaveProperty('cachePerMillion');
  });
  it('has no next without a schedule', () => {
    expect(currentPrice({ inputPerMillion: 1, outputPerMillion: 2 }, at('2026-12-07T00:30:00Z'))).not.toHaveProperty('next');
  });
});
