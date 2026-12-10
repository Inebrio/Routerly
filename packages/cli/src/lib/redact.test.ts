import { describe, it, expect } from 'vitest';
import { redactSecrets } from './redact.js';

const hex = 'a'.repeat(64);
describe('redactSecrets', () => {
  it('masks router, api and mcp tokens by shape', () => {
    const out = redactSecrets(`a sk-rt-${hex} b sk-rt-api-${hex} c sk-rt-mcp-${hex}`);
    expect(out).toBe('a sk-rt-*** b sk-rt-api-*** c sk-rt-mcp-***');
  });
  it('masks a manual router token whole, letters, "_" and "-" included (ROUT-1313)', () => {
    expect(redactSecrets('x sk-rt-Q7vK2mX9pL4w-R8tZ_1nB6cJ3hF5gD0sA y')).toBe('x sk-rt-*** y');
    expect(redactSecrets(`sk-rt-mcpgw-${hex}`)).toBe('sk-rt-mcpgw-***');
  });
  it('masks exact extra values of any format', () => {
    expect(redactSecrets('key = "free-form-key"', ['free-form-key'])).toBe('key = "***"');
  });
  it('ignores empty extras and leaves other text', () => {
    expect(redactSecrets('plain', [''])).toBe('plain');
  });
});
