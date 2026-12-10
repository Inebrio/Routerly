import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { QuotaWindowStatus } from '@routerly/shared';
import i18n from '../i18n';
import { compactWindows, QuotaWindowBars } from './QuotaWindowBars';
import { localTime } from '../utils/localTime';

const t = i18n.t.bind(i18n);
const NOW = new Date('2026-03-10T12:00:00.000Z');
const IN_3H = '2026-03-10T15:00:00.000Z';
const win = (o: Partial<QuotaWindowStatus> = {}): QuotaWindowStatus => ({
  window: 'unified-5h', kind: 'session', unit: 'percent', limit: 100, used: 42, remaining: 58,
  resetsAt: IN_3H, readAt: '2026-03-10T11:00:00.000Z', origin: 'header', stale: false, ...o,
});
const week = (o: Partial<QuotaWindowStatus> = {}) => win({ window: 'unified-7d', kind: 'weekly', used: 10, remaining: 90, ...o });
const show = (windows: QuotaWindowStatus[], compact = false) =>
  render(<MemoryRouter><QuotaWindowBars windows={windows} compact={compact} moreHref="/c1" /></MemoryRouter>);
const text = () => document.body.textContent ?? '';

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NOW); });
afterEach(() => { vi.useRealTimers(); });

describe.each([false, true])('QuotaWindowBars (compact=%s)', compact => {
  it('shows session and week with percentage, time to reset and origin', () => {
    show([win(), week()], compact);
    expect(screen.getAllByRole('progressbar').map(b => b.getAttribute('aria-valuenow'))).toEqual(['42', '10']);
    for (const s of ['5-hour session', 'Weekly (7 days)', '42', '10', 'in 3 hours', localTime(IN_3H, 'en', NOW), t('connections.form.quota.live.origin_header')])
      expect(text()).toContain(s);
  });

  it('says stale and up to date in words', () => {
    show([win({ stale: true }), week()], compact);
    expect(screen.getAllByText(t('connections.form.quota.live.stale'))).toHaveLength(1);
    expect(text()).toContain(t('connections.quota.fresh'));
  });

  it('a prepaid balance leads with the amount left', () => {
    const { resetsAt: _r, ...w } = win({ window: 'balance', kind: 'balance', unit: 'usd', limit: 20, used: 7.5, remaining: 12.5, origin: 'provider' });
    show([w], compact);
    expect(screen.getByTestId('quota-balance').textContent).toBe(t('connections.quota.remaining', { value: `12.5 ${t('connections.form.quota.live.unit_usd')}` }));
  });

  it('a declared balance is money: units read as USD, as in the form', () => {
    show([win({ window: 'balance', kind: 'balance', unit: 'units', limit: 20, used: 7.5, remaining: 12.5, origin: 'declared' })], compact);
    expect(screen.getByTestId('quota-balance').textContent).toBe(t('connections.quota.remaining', { value: `12.5 ${t('connections.form.quota.live.unit_usd')}` }));
  });

  it('a window without a ceiling has values only, no bar and no percentage', () => {
    const { resetsAt: _r, ...w } = win({ window: 'monthly', kind: 'monthly', unit: 'units', limit: 0, used: 7, remaining: 0 });
    show([w], compact);
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(text()).not.toContain('%');
  });

  it('a reset already past is not told as time to come', () => {
    show([win({ resetsAt: '2026-03-10T11:00:00.000Z' })], compact);
    expect(text()).not.toContain('ago');
    expect(text()).toContain(t('connections.quota.resets', { time: localTime('2026-03-10T11:00:00.000Z', 'en', NOW) }));
  });
});

describe('compactWindows', () => {
  const keys = (w: QuotaWindowStatus[]) => compactWindows(w).map(x => x.window);
  it('keeps session and week, and a third window only when it is tighter than both', () => {
    const opus = week({ window: 'unified-7d_opus', used: 95, remaining: 5 });
    expect(keys([opus, week(), win()])).toEqual(['unified-5h', 'unified-7d', 'unified-7d_opus']);
    expect(keys([week({ window: 'unified-7d_opus', used: 1, remaining: 99 }), week(), win()])).toEqual(['unified-5h', 'unified-7d']);
  });
  it('without session and week takes the two tightest, unknown last', () => {
    const w = (window: string, used: number, limit = 100) => win({ window, kind: 'rolling', limit, used, remaining: Math.max(0, limit - used) });
    expect(keys([w('requests', 10), w('x', 1, 0), w('tokens', 80), w('daily', 50)])).toEqual(['tokens', 'daily']);
  });
  it('compact list links to the rest', () => {
    show([win(), week(), week({ window: 'unified-7d_sonnet', used: 0, remaining: 100 })], true);
    expect(screen.getByRole('link', { name: /\+1/ }).getAttribute('href')).toBe('/c1');
  });
});
