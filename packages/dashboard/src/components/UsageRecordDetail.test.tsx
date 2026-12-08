import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import '../i18n';
import { UsageRecordDetail } from './UsageRecordDetail';
import type { UsageRecord } from '../api';
import type { CacheSwitchStat } from '@routerly/shared';

const record = (cacheSwitch?: CacheSwitchStat): UsageRecord => ({
  id: 'u1', timestamp: '2026-12-04T10:00:00Z', routerId: 'r', modelId: 'm', inputTokens: 1000, outputTokens: 5, cost: 0.001, latencyMs: 10, outcome: 'success',
  ...(cacheSwitch ? { cacheSwitch } : {}),
});
const cacheSwitch = (pinReleased?: CacheSwitchStat['pinReleased']): CacheSwitchStat => ({
  fromModel: 'model-a', contextTokens: 1200, rewrittenTokens: 300, cost: 0.0009, reason: 'model_change', ...(pinReleased ? { pinReleased } : {}),
});
const field = (label: string) => screen.getByText(label).nextElementSibling?.textContent;

// ROUT-1266: when the inertia hold was released before this call, the detail says why, in the reader's language.
describe('UsageRecordDetail — cache affinity release (ROUT-1266)', () => {
  const reasons: [string, string][] = [
    ['limit', 'Limit reached'],
    ['privacy', 'Privacy'],
    ['resilience', 'Provider cooling down or failing'],
    ['excluded_by_policy', 'Excluded by policy'],
    ['model_unavailable', 'Model no longer available'],
    ['client_model', 'Client asked for another model'],
    ['demoted', 'Demoted by policies'],
    ['upstream_failed', 'Held model failed'],
  ];
  it.each(reasons)('reason %s shows its translated text under "Hold released"', (reason, text) => {
    render(<MemoryRouter><UsageRecordDetail record={record(cacheSwitch(reason as CacheSwitchStat['pinReleased']))} routers={[]} /></MemoryRouter>);
    expect(field('Hold released')).toBe(text);
  });

  it('a call without a released hold shows no "Hold released" field', () => {
    render(<MemoryRouter><UsageRecordDetail record={record(cacheSwitch())} routers={[]} /></MemoryRouter>);
    expect(screen.queryByText('Hold released')).toBeNull();
    // The block itself is still there: the release field is the only addition.
    expect(screen.getByTestId('cache-switch-block')).toBeTruthy();
  });

  it('an unknown reason says n/a, never the raw key', () => {
    const unknown = cacheSwitch('some_future_reason' as CacheSwitchStat['pinReleased']);
    render(<MemoryRouter><UsageRecordDetail record={record(unknown)} routers={[]} /></MemoryRouter>);
    expect(field('Hold released')).toBe('n/a');
    expect(screen.queryByText('some_future_reason')).toBeNull();
  });
});