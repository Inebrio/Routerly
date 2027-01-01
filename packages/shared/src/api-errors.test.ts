import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { API_ERROR_CODES, API_ERROR_MESSAGES, API_ERROR_REASONS, LEGACY_API_ERROR_CODES, SESSION_ENDED_CODES } from './types/api-errors.js';

describe('API error catalog', () => {
  it('has no code twice between the catalog and the legacy list', () => {
    expect(new Set(API_ERROR_CODES).size).toBe(API_ERROR_CODES.length);
    expect(LEGACY_API_ERROR_CODES.filter(c => c in API_ERROR_MESSAGES)).toEqual([]);
  });

  it('uses snake_case codes and no parameter named like an i18next option', () => {
    const reserved = ['count', 'context', 'ns', 'lng', 'defaultValue', 'replace'];
    for (const [code, message] of Object.entries(API_ERROR_MESSAGES)) {
      expect(code).toMatch(/^[a-z][a-z0-9_]*$/);
      const params = [...message.matchAll(/\{\{(.*?)\}\}/g)].map(m => m[1]!);
      expect(params.filter(p => reserved.includes(p) || !/^\w+$/.test(p))).toEqual([]);
    }
  });

  const doc = () => readFileSync(new URL('../../../docs/api/errors.md', import.meta.url), 'utf8');
  const placeholders = (s: string) => [...s.matchAll(/\{\{(\w+)\}\}/g)].map(m => m[1]!);
  const named = (cell: string) => [...cell.matchAll(/`(\w+)`/g)].map(m => m[1]!);
  const isVariant = (key: string) => key in API_ERROR_REASONS;

  it('is listed in docs/api/errors.md code by code, with the same parameters', () => {
    const codes = doc().split('\n## Variants')[0]!;
    const rows = [...codes.matchAll(/^\| `([a-z0-9_]+)` \|[^|]*\|[^|]*\|([^|]*)\|$/gm)]
      .map(row => [row[1]!, named(row[2]!)]);
    const catalog = Object.entries(API_ERROR_MESSAGES).filter(([key]) => !isVariant(key))
      .map(([code, message]) => [code, placeholders(message)]);
    expect(rows).toEqual(catalog);
  });

  it('lists every variant in docs/api/errors.md with its code, sentence and parameters', () => {
    const variants = doc().split('\n## Variants')[1]!.split('\n## ')[0]!;
    const rows = [...variants.matchAll(/^\| `([a-z0-9_]+)` \| `([a-z0-9_]+)` \| `([^`]*)` \|([^|]*)\|$/gm)]
      .map(row => [row[1]!, row[2]!, row[3]!, named(row[4]!)]);
    const catalog = Object.entries(API_ERROR_REASONS)
      .map(([reason, code]) => [reason, code, API_ERROR_MESSAGES[reason as keyof typeof API_ERROR_MESSAGES], placeholders(API_ERROR_MESSAGES[reason as keyof typeof API_ERROR_MESSAGES])]);
    expect(rows).toEqual(catalog);
  });

  it('points every variant at a code, never at another variant', () => {
    for (const [reason, code] of Object.entries(API_ERROR_REASONS)) {
      expect(API_ERROR_MESSAGES).toHaveProperty(reason);
      expect(API_ERROR_CODES, reason).toContain(code);
      expect(API_ERROR_CODES).not.toContain(reason);
    }
  });

  it('is exported whole by both entries of the package', async () => {
    const [own, node, browser] = await Promise.all([import('./types/api-errors.js'), import('./index.js'), import('./browser.js')]);
    for (const entry of [node, browser] as Record<string, unknown>[]) {
      for (const [name, value] of Object.entries(own)) expect(entry[name], name).toBe(value);
    }
  });

  it('ends the session only on catalog codes', () => {
    for (const code of SESSION_ENDED_CODES) expect(API_ERROR_MESSAGES).toHaveProperty(code);
  });
});
