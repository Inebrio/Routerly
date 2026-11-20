import { describe, it, expect } from 'vitest';
import { redactSecrets } from './redact-secrets.js';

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
