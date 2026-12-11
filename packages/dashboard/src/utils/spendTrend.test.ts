import { describe, it, expect } from 'vitest';
import type { SpendGroupSeries } from '@routerly/shared';
import { trendChartData } from './spendTrend';

const at = (h: number) => `2026-12-10T${String(h).padStart(2, '0')}:00:00.000Z`;
const window = { since: at(0), until: at(6) };
const series = (over: Partial<SpendGroupSeries> = {}): SpendGroupSeries => ({
  metric: 'calls', bucket: 'hour', limitValue: 10, points: [{ at: at(0), value: 0 }, { at: at(1), value: 2 }, { at: at(2), value: 4 }],
  projection: { at: at(6), value: 12 }, ...over,
});

describe('trendChartData (ROUT-1395)', () => {
  it('draws the limit on every point and extends the projection to the reset at the same step', () => {
    const data = trendChartData(series(), window);
    expect(data.map(p => p.label)).toEqual([0, 1, 2, 3, 4, 5, 6].map(at));
    expect(data.map(p => p.used)).toEqual([0, 2, 4, null, null, null, null]);
    expect(data.map(p => p.projected)).toEqual([null, null, 4, 6, 8, 10, 12]);
    expect(data.every(p => p.limit === 10)).toBe(true);
  });

  it('adds no point and no projection key without a projection', () => {
    const data = trendChartData(series({ projection: null }), window);
    expect(data).toHaveLength(3);
    expect(data.some(p => 'projected' in p)).toBe(false);
  });

  it('has no limit key without a limit, and is empty without points', () => {
    expect(trendChartData(series({ limitValue: null, projection: null }), window).some(p => 'limit' in p)).toBe(false);
    expect(trendChartData(series({ points: [] }), window)).toEqual([]);
  });

  it('uses the bucket as the step when the series has one point', () => {
    const data = trendChartData(series({ points: [{ at: at(4), value: 3 }], projection: { at: at(6), value: 9 } }), window);
    expect(data.map(p => p.projected)).toEqual([3, 6, 9]);
  });
});
