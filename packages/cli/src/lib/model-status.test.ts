import { describe, it, expect } from 'vitest';
import { describeTest } from './model-status.js';

describe('describeTest (ROUT-935)', () => {
  it('names the connection when an OAuth token is refused, without repeating the raw text', () => {
    const line = describeTest('claude-935', {
      ok: false, latencyMs: 120, code: 'auth_failed', connection: 'Claude Max',
      detail: 'The OAuth token of connection "Claude Max" is invalid or expired. Reconnect the account or save a new token.',
    });
    expect(line).toBe('claude-935: failed — the OAuth token of connection "Claude Max" is invalid or expired');
  });

  it('keeps the provider text for an API-key refusal', () => {
    const line = describeTest('gpt-5.1', { ok: false, latencyMs: 10, code: 'auth_failed', detail: '401 invalid x-api-key' });
    expect(line).toBe('gpt-5.1: failed — the provider refused the credentials (401 invalid x-api-key)');
  });
});
