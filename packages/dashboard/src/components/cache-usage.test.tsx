import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import '../i18n';
import { TokensCard } from './savings';
import { UsageRecordDetail } from './UsageRecordDetail';
import type { UsageRecord } from '../api';

const record = (extra: Partial<UsageRecord>): UsageRecord => ({
  id: 'u1', timestamp: '2026-12-04T10:00:00Z', routerId: 'r', modelId: 'm', inputTokens: 1000, outputTokens: 5, cost: 0.001, latencyMs: 10, outcome: 'success', ...extra,
});
const field = (label: string) => screen.getByText(label).nextElementSibling?.textContent;

describe('prompt cache on the dashboard (ROUT-1135)', () => {
  it('call detail: reads, writes and input not cached', () => {
    render(<MemoryRouter><UsageRecordDetail record={record({ cachedInputTokens: 600, cacheCreationInputTokens: 0 })} routers={[]} /></MemoryRouter>);
    expect(field('Cache read tokens')).toBe((600).toLocaleString());
    expect(field('Cache write tokens')).toBe('0');
    expect(field('Input tokens not cached')).toBe((400).toLocaleString());
  });

  it('call detail: a record without cache data says it was not reported, never 0', () => {
    render(<MemoryRouter><UsageRecordDetail record={record({})} routers={[]} /></MemoryRouter>);
    for (const label of ['Cache read tokens', 'Cache write tokens', 'Input tokens not cached']) expect(field(label)).toBe('not reported by the provider');
  });

  it('tokens card: the three values, and the calls left out', () => {
    render(<MemoryRouter><TokensCard inputTokens={1050} outputTokens={5} cache={{ cachedInputTokens: 600, cacheCreationInputTokens: null, uncachedInputTokens: 400, unknownCacheCalls: 2 }} /></MemoryRouter>);
    expect(screen.getByText('Cache: 600 read · n/a written · 400 not cached · 2 calls without cache data')).toBeTruthy();
  });

  it('tokens card: no cache line for an empty window', () => {
    render(<MemoryRouter><TokensCard inputTokens={0} outputTokens={0} cache={{ cachedInputTokens: null, cacheCreationInputTokens: null, uncachedInputTokens: null, unknownCacheCalls: 0 }} /></MemoryRouter>);
    expect(screen.queryByText(/Cache:/)).toBeNull();
  });
});
