import { describe, it, expect } from 'vitest';
import { NOTIFICATION_EVENTS } from './config.js';
import {
  NOTIFICATION_CATEGORIES,
  NOTIFICATION_EVENT_CATALOG,
  notificationTitle,
  notificationCategory,
  notificationCause,
} from './notifications.js';

describe('notification catalog', () => {
  it('covers every canonical event', () => {
    for (const event of NOTIFICATION_EVENTS) {
      const meta = NOTIFICATION_EVENT_CATALOG[event];
      expect(meta, event).toBeDefined();
      expect(meta.title.length, event).toBeGreaterThan(0);
      expect(NOTIFICATION_CATEGORIES).toContain(meta.category);
    }
  });

  it('has no entry for an event that is not canonical', () => {
    const canonical = new Set<string>(NOTIFICATION_EVENTS);
    for (const event of Object.keys(NOTIFICATION_EVENT_CATALOG)) {
      expect(canonical.has(event), event).toBe(true);
    }
  });

  it('titles a known event from the catalog', () => {
    expect(notificationTitle('provider.rate_limited')).toBe('Provider rate limited');
  });

  it('falls back to a readable slug for an unknown event', () => {
    expect(notificationTitle('cache.entry_evicted')).toBe('Cache entry evicted');
    expect(notificationTitle('')).toBe('');
  });

  it('resolves the category by prefix for an unknown event', () => {
    expect(notificationCategory('provider.timeout')).toBe('provider');
    expect(notificationCategory('auth.session_expired')).toBe('security');
    expect(notificationCategory('cache.entry_evicted')).toBe('system');
  });
});

describe('notification cause', () => {
  it('is empty when the details say nothing', () => {
    expect(notificationCause('system.startup')).toBe('');
    expect(notificationCause('provider.error', {})).toBe('');
  });

  it('carries the provider error verbatim after the model it hit', () => {
    expect(
      notificationCause('provider.error', {
        modelId: 'gpt-4o',
        provider: 'openai',
        error: '429 Too Many Requests: rate limit reached for gpt-4o',
      }),
    ).toBe('gpt-4o on openai · 429 Too Many Requests: rate limit reached for gpt-4o');
  });

  it('names the model alone when the provider is missing', () => {
    expect(notificationCause('provider.degraded', { modelId: 'sonnet', consecutiveErrors: 3 })).toBe(
      'sonnet · 3 consecutive failures',
    );
  });

  it('explains a routing failure', () => {
    expect(notificationCause('routing.no_candidates', { requestedModel: 'gpt-5' })).toBe(
      'requested gpt-5',
    );
    expect(notificationCause('routing.no_candidates', {})).toBe('no candidate left after filtering');
  });

  it('explains a fallback', () => {
    expect(
      notificationCause('routing.fallback_used', {
        primaryModelId: 'gpt-4o',
        fallbackModelId: 'sonnet',
      }),
    ).toBe('gpt-4o replaced by sonnet');
  });

  it('says when the fallback is a subscription quota model (ROUT-1063)', () => {
    expect(
      notificationCause('routing.fallback_used', {
        primaryModelId: 'gpt-4o',
        fallbackModelId: 'anthropic-oauth/sonnet',
        quotaFallback: true,
      }),
    ).toBe('gpt-4o replaced by anthropic-oauth/sonnet · quota model');
    expect(
      notificationCause('routing.fallback_used', {
        primaryModelId: 'gpt-4o',
        fallbackModelId: 'sonnet',
        quotaFallback: false,
      }),
    ).toBe('gpt-4o replaced by sonnet');
  });

  it('explains a budget threshold', () => {
    expect(
      notificationCause('budget.threshold_reached', { pct: 80, metric: 'cost', window: 'day' }),
    ).toBe('80% of the cost limit per day');
  });

  it('explains the consumption alerts of a router (ROUT-1274)', () => {
    expect(notificationCategory('budget.quota_rate_exceeded')).toBe('budget');
    expect(notificationCause('budget.quota_rate_exceeded', { routerId: 'r1', value: 1500, threshold: 1000, windowMinutes: 60, mainModelId: 'sub/claude' }))
      .toBe('1500 quota tokens, threshold 1000 · last 60 minutes · mostly sub/claude');
    expect(notificationCause('budget.cache_writes_exceeded', { value: 4200, threshold: 3000, windowMinutes: 60, mainModelId: null }))
      .toBe('4200 cache write tokens per message, threshold 3000 · last 60 minutes');
  });

  it('quota titles are neutral: they serve model limits and connection windows (ROUT-1294)', () => {
    expect(notificationTitle('budget.quota_threshold_reached')).toBe('Quota near its limit');
    expect(notificationTitle('budget.quota_exhausted')).toBe('Quota exhausted');
    expect(notificationTitle('budget.quota_reset')).toBe('Quota reset');
  });

  it('explains a connection quota alert: connection, window in words, percentage, threshold, reset in UTC (ROUT-1294)', () => {
    const base = { connectionId: 'c1', connectionLabel: 'Claude Max', providerId: 'anthropic-oauth', source: 'provider' };
    expect(notificationCause('budget.quota_threshold_reached', { ...base, window: 'unified-5h', pct: 85, threshold: 80, resetsAt: '2026-12-08T15:00:00.000Z' }))
      .toBe('Claude Max · 5-hour session · 85% used, threshold 80% · resets 2026-12-08 15:00 UTC');
    expect(notificationCause('budget.quota_exhausted', { ...base, window: 'unified-7d', pct: 100, resetsAt: '2026-12-10T09:30:00Z' }))
      .toBe('Claude Max · 7-day window · 100% used · resets 2026-12-10 09:30 UTC');
    expect(notificationCause('budget.quota_threshold_reached', { ...base, window: 'unified-7d_opus', modelId: 'claude-opus', pct: 50, threshold: 50 }))
      .toBe('Claude Max · 7-day window of the opus family · 50% used, threshold 50%');
    expect(notificationCause('budget.quota_reset', { ...base, window: 'unified-5h', pct: 10, resetsAt: '2026-12-08T15:00:00Z' }))
      .toBe('Claude Max · 5-hour session · reset at 2026-12-08 15:00 UTC · now 10% used');
    expect(notificationCause('budget.quota_exhausted', { connectionId: 'c1', window: 'five_hour' })).toBe('c1 · 5-hour session');
    expect(notificationCause('budget.quota_exhausted', { connectionId: 'c1', window: 'unified' })).toBe('c1 · subscription');
  });

  it('keeps the model wording of a model limit quota alert', () => {
    expect(notificationCause('budget.quota_threshold_reached', { modelId: 'anthropic/haiku', metric: 'calls', window: 'session', pct: 80 })).toBe('anthropic/haiku');
  });

  it('shows who failed to sign in', () => {
    expect(notificationCause('auth.login_failed', { email: 'nobody@example.com' })).toBe(
      'nobody@example.com',
    );
  });

  it('shows the router name on config events', () => {
    expect(notificationCause('config.router_deleted', { name: 'Staging' })).toBe('Staging');
  });

  it('turns a machine reason into words', () => {
    expect(notificationCause('auth.token_invalid', { reason: 'token_revoked' })).toBe(
      'token revoked',
    );
  });

  it('ignores blank and non-string details', () => {
    expect(notificationCause('provider.error', { modelId: '   ', provider: 42, error: '' })).toBe('');
  });
});
