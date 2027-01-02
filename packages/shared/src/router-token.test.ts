import { describe, it, expect } from 'vitest';
import { routerTokenIssue, ROUTER_TOKEN_RESERVED_PREFIXES, routerTokenIssueParams } from './router-token.js';
import { API_ERROR_CODES, API_ERROR_MESSAGES } from './types/api-errors.js';

// A strong manual body: 40 chars, mixed alphabet, no runs.
const BODY = 'Q7vK2mX9pL4wR8tZ1nB6cJ3hF5gD0sA_yE-uT9oW';
const ok = `sk-rt-${BODY}`;

describe('routerTokenIssue', () => {
  it('accepts a strong manual token and a generated-style hex token', () => {
    expect(routerTokenIssue(ok)).toBeNull();
    expect(routerTokenIssue('sk-rt-3f9a1c7e5b2d8046af13ce97b5d20864f1a3c5e7092b4d6f8a1c3e5079b2d4f6')).toBeNull();
  });

  it('refuses characters outside [A-Za-z0-9_-], including inner spaces', () => {
    expect(routerTokenIssue(`${ok}!`)).toBe('token_invalid_chars');
    expect(routerTokenIssue(`sk-rt-${BODY.slice(0, 20)} ${BODY.slice(20)}`)).toBe('token_invalid_chars');
    expect(routerTokenIssue(`sk-rt-${BODY}è`)).toBe('token_invalid_chars');
  });

  it('requires the sk-rt- prefix', () => {
    expect(routerTokenIssue(BODY + BODY)).toBe('token_prefix_required');
    expect(routerTokenIssue('')).toBe('token_prefix_required');
    expect(routerTokenIssue(`SK-RT-${BODY}`)).toBe('token_prefix_required');
  });

  it('refuses every reserved credential prefix', () => {
    expect(ROUTER_TOKEN_RESERVED_PREFIXES).toEqual(['sk-rt-mcp-', 'sk-rt-api-', 'sk-rt-mcpgw-', 'sk-rt-int-']);
    for (const p of ROUTER_TOKEN_RESERVED_PREFIXES) expect(routerTokenIssue(`${p}${BODY}`)).toBe('token_prefix_reserved');
  });

  it('needs at least 32 characters after the prefix and at most 128 in total', () => {
    expect(routerTokenIssue(`sk-rt-${BODY.slice(0, 31)}`)).toBe('token_too_short');
    expect(routerTokenIssue(`sk-rt-${BODY.slice(0, 32)}`)).toBeNull();
    const long = (BODY + BODY + BODY + BODY).slice(0, 122); // 6 + 122 = 128
    expect(routerTokenIssue(`sk-rt-${long}`)).toBeNull();
    expect(routerTokenIssue(`sk-rt-${long}x`)).toBe('token_too_long');
  });

  it('refuses weak bodies: few distinct characters, low entropy, runs of 6 equal or consecutive', () => {
    expect(routerTokenIssue(`sk-rt-${'ab'.repeat(20)}`)).toBe('token_weak');
    expect(routerTokenIssue(`sk-rt-${'0123456789'.split('').reverse().join('').repeat(4)}`)).toBe('token_weak'); // 9876543210: descending run
    expect(routerTokenIssue(`sk-rt-Q7vK2mX9pL4wR8tZ1nB6cJ3hF5gD0sAaaaaaa`)).toBe('token_weak'); // six equal
    expect(routerTokenIssue(`sk-rt-Q7vK2mX9pL4wR8tZ1nB6cJ3hF5gD0sAabcdef`)).toBe('token_weak'); // six ascending
    expect(routerTokenIssue(`sk-rt-Q7vK2mX9pL4wR8tZ1nB6cJ3hF5gD0sAaaaaa`)).toBeNull(); // five equal is fine
    // 10 distinct characters but too little entropy: 32 chars dominated by one symbol.
    expect(routerTokenIssue('sk-rt-x1x2x3x4x5x6x7x8x9xAxBxCxxyxxyxx')).toBe('token_weak');
  });

  it('has a catalog sentence for every issue, with exactly the params its sentence names, never the value', () => {
    const codes = ['token_invalid_chars', 'token_prefix_required', 'token_prefix_reserved', 'token_too_short', 'token_too_long', 'token_weak', 'token_taken'] as const;
    for (const code of codes) {
      expect(API_ERROR_CODES).toContain(code);
      const named = [...API_ERROR_MESSAGES[code].matchAll(/\{\{(\w+)\}\}/g)].map(m => m[1]!);
      expect([code, Object.keys(routerTokenIssueParams(code)).sort()]).toEqual([code, named.sort()]);
    }
  });
});
