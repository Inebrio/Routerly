import { describe, it, expect } from 'vitest';
import { redactErrorInPlace, redactSecrets } from './redact-secrets.js';

describe('redactSecrets', () => {
  it('masks the literal key echoed by the provider', () => {
    expect(redactSecrets('Incorrect API key provided: invalid-key.', ['invalid-key'])).toBe('Incorrect API key provided: [redacted].');
  });
  it('masks well-known token shapes without a known secret', () => {
    expect(redactSecrets('bad sk-abcdef1234567890 and Bearer abc.def.ghi12345')).toBe('bad [redacted] and [redacted]');
  });
  it('leaves clean text and ignores empty secrets', () => {
    expect(redactSecrets('rate limited', [undefined, ''])).toBe('rate limited');
  });
});

describe('redactErrorInPlace', () => {
  it('masks message, stack and nested SDK body fields of the same error', () => {
    const err = Object.assign(new Error('401 Incorrect API key provided: invalid-key'), {
      status: 401, error: { message: 'Incorrect API key provided: invalid-key', nested: { detail: 'invalid-key' } },
    });
    expect(redactErrorInPlace(err, ['invalid-key'])).toBe(err);
    expect(err.message).toBe('401 Incorrect API key provided: [redacted]');
    expect(err.stack).not.toContain('invalid-key');
    expect(JSON.stringify(err)).not.toContain('invalid-key');
    expect(err.status).toBe(401);
  });
  it('tolerates non-objects and cycles', () => {
    expect(redactErrorInPlace('x', ['x'])).toBe('x');
    const a: Record<string, unknown> = { m: 'sk-abcdefghijkl' };
    a.self = a;
    redactErrorInPlace(a);
    expect(a.m).toBe('[redacted]');
  });
});
