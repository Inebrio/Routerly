import { describe, it, expect } from 'vitest';
import { ProviderLimitPausedError, providerPauseMessage, unavailableAnswer, retryAfterSeconds } from './provider-pause.js';

const NOW = Date.parse('2026-12-08T10:00:00.000Z');
const paused = [
  { modelId: 'max/opus', connection: 'Claude Max', until: Date.parse('2026-12-10T08:00:00.000Z'), window: 'unified-7d', origin: 'provider' as const },
  { modelId: 'max/sonnet', connection: 'Claude Max', until: Date.parse('2026-12-10T08:00:00.000Z'), window: 'unified-7d', origin: 'provider' as const },
  { modelId: 'team/haiku', connection: 'Team', until: Date.parse('2026-12-08T10:05:00.000Z'), origin: 'retry-after' as const },
];

describe('provider pause answer (ROUT-1089)', () => {
  it('names every paused connection once, with its window and the ISO UTC reset, and the first reset to retry at', () => {
    const msg = providerPauseMessage(paused);
    expect(msg).toBe(
      'Provider usage limit reached on connections "Claude Max" (window unified-7d, resets at 2026-12-10T08:00:00Z), '
      + '"Team" (resets at 2026-12-08T10:05:00Z): no model of this router can serve the request until then. Retry after 2026-12-08T10:05:00Z.',
    );
    expect(msg).not.toContain('Usage limit exceeded');
  });

  it('retry-after is the seconds until the first reset, at least 1', () => {
    expect(retryAfterSeconds(paused, NOW)).toBe(300);
    expect(retryAfterSeconds([{ ...paused[2]!, until: NOW - 5 }], NOW)).toBe(1);
  });

  it('answers 429 rate_limit_error in the Anthropic shape with retry-after', () => {
    const a = unavailableAnswer('anthropic', 429, 'provider_limit_paused', 'msg', 300);
    expect(a).toEqual({ kind: 'block', status: 429, body: { type: 'error', error: { type: 'rate_limit_error', message: 'msg' } }, headers: { 'retry-after': '300' } });
  });

  it('answers 429 in the OpenAI shape with the code, and without retry-after when none is given', () => {
    expect(unavailableAnswer('openai', 429, 'provider_limit_paused', 'msg', 12)).toEqual({
      kind: 'block', status: 429, body: { error: { message: 'msg', type: 'rate_limit_error', param: null, code: 'provider_limit_paused' } }, headers: { 'retry-after': '12' },
    });
    expect(unavailableAnswer('openai', 503, 'no_models_available', 'x').headers).toBeUndefined();
  });

  it('the typed error carries the pauses and a code-prefixed message', () => {
    const err = new ProviderLimitPausedError(paused);
    expect(err.paused).toBe(paused);
    expect(err.message.startsWith('provider_limit_paused: ')).toBe(true);
  });
});
