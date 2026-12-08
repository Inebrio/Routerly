import React from 'react';
import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import type { CacheQuotaMetrics, CacheQuotaSummary, SavingsSummary } from '@routerly/shared';
import i18n from '../i18n';
import { CacheQuotaSection } from './CacheQuotaSection';

const t = i18n.t.bind(i18n);

const metrics = (over: Partial<CacheQuotaMetrics> = {}): CacheQuotaMetrics => ({
  hitRate: 0.5, callsWithoutCacheData: 0, requests: 4, requestsWithoutTrace: 0, cacheWriteTokensPerMessage: 1200, requestsWithCacheWrites: 4,
  tasks: 2, callsWithoutTask: 0, modelSwitchesPerTask: 0.5, routingCallsPerRequest: 1.25, routingCallsWithoutTrace: 0,
  quotaCalls: 3, quotaTokens: 9000, quotaTokensLastHour: 2500, quotaTokensPeakHour: { hour: '2026-12-07T14:00:00.000Z', tokens: 4000 },
  quotaShare: 0.25, unweightedCalls: 0, unknownTokenCalls: 0, unclassifiedCalls: 0, ...over,
});

const summary = (total: CacheQuotaMetrics, byModel: Record<string, CacheQuotaMetrics> = {}): CacheQuotaSummary =>
  ({ total, byRouter: {}, byModel });

const savings = { cache: { inputTokens: 3000, cost: 0.0123 } } as SavingsSummary;

describe('CacheQuotaSection (ROUT-1137)', () => {
  it('shows the five measures of the window, with the saving on the hit rate card', () => {
    render(<CacheQuotaSection summary={summary(metrics(), { 'gpt-x': metrics() })} savings={savings} cachedInputTokens={3600} />);
    const cards = screen.getByTestId('cache-quota-cards');
    expect(within(cards).getByText(t('cacheQuota.hitRate'))).toBeTruthy();
    expect(within(cards).getByText('50.0%')).toBeTruthy();
    expect(within(cards).getByText(t('cacheQuota.hitRateSaved', { tokens: '3,600', saved: '$0.0123' }))).toBeTruthy();
    expect(within(cards).getByText('1.2k')).toBeTruthy();
    expect(within(cards).getByText('0.5')).toBeTruthy();
    expect(within(cards).getByText('1.25')).toBeTruthy();
    expect(within(cards).getByText('2.5k')).toBeTruthy();
    expect(within(cards).getByText(t('cacheQuota.share', { share: '25.0%' }))).toBeTruthy();
  });

  it('names every token read from the cache, also those of unpriced calls the saving leaves out (ROUT-1056)', () => {
    render(<CacheQuotaSection summary={summary(metrics())} savings={savings} cachedInputTokens={7200} />);
    const card = screen.getByTestId('cache-quota-hit-rate');
    expect(within(card).getByText(t('cacheQuota.hitRateSaved', { tokens: '7,200', saved: '$0.0123' }))).toBeTruthy();
  });

  it('a single router in view shows its own share of the connection quota (the total has none)', () => {
    const one = metrics({ quotaShare: 0.4 });
    const sum = { total: metrics({ quotaShare: null }), byRouter: { r1: one }, byModel: {} } as CacheQuotaSummary;
    render(<CacheQuotaSection summary={sum} routerId="r1" />);
    expect(screen.getByText(t('cacheQuota.share', { share: '40.0%' }))).toBeTruthy();
  });

  it('shows n/a with its reason when no call reported cache data, never 0%', () => {
    render(<CacheQuotaSection summary={summary(metrics({ hitRate: null }))} />);
    const card = screen.getByTestId('cache-quota-hit-rate');
    expect(within(card).getByText(t('cacheQuota.noValue'))).toBeTruthy();
    expect(within(card).getByText(t('cacheQuota.noCacheData'))).toBeTruthy();
    expect(screen.queryByText('0.0%')).toBeNull();
  });

  it('shows a note, not an empty card, when no model drew on a quota', () => {
    render(<CacheQuotaSection summary={summary(metrics({ quotaCalls: 0, quotaTokensLastHour: null, quotaTokensPeakHour: null, quotaShare: null }))} />);
    expect(screen.queryByTestId('cache-quota-hour')).toBeNull();
    expect(screen.getByText(t('cacheQuota.noQuota'))).toBeTruthy();
  });

  it('names the calls the quota figures leave out', () => {
    render(<CacheQuotaSection summary={summary(metrics({ unweightedCalls: 2, unknownTokenCalls: 1 }))} />);
    expect(screen.getByText(t('cacheQuota.excluded', { count: 3 }))).toBeTruthy();
  });

  it('a passthrough window measures nothing: one note, no values', () => {
    render(<CacheQuotaSection summary={summary(metrics(), { 'gpt-x': metrics() })} passthrough />);
    expect(screen.getByText(t('cacheQuota.passthrough'))).toBeTruthy();
    expect(screen.queryByTestId('cache-quota-cards')).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('one row per model with the same measures, busiest model first', () => {
    const byModel = {
      'small-model': metrics({ requests: 1, hitRate: null }),
      'big-model': metrics({ requests: 9, hitRate: 0.8 }),
    };
    render(<CacheQuotaSection summary={summary(metrics(), byModel)} />);
    const rows = screen.getAllByRole('row').slice(1);
    expect(rows[0]!.textContent).toContain('big-model');
    expect(rows[0]!.textContent).toContain('80.0%');
    expect(rows[1]!.textContent).toContain('small-model');
    expect(rows[1]!.textContent).toContain(t('cacheQuota.noValue'));
  });
});
