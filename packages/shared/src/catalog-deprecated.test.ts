import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

// Models shut down by their provider (https://developers.openai.com/api/docs/deprecations, checked 2026-11-11).
const SHUT_DOWN: Record<string, string[]> = { openai: ['gpt-4.1-nano', 'o1'] };

describe('bundled provider catalog', () => {
  it('does not list models already shut down by the provider', () => {
    const catalog = JSON.parse(readFileSync(new URL('./conf/providers.json', import.meta.url), 'utf8'));
    for (const [provider, ids] of Object.entries(SHUT_DOWN)) {
      const listed = (catalog[provider].models as { id: string }[]).map((m) => m.id);
      for (const id of ids) expect(listed).not.toContain(id);
    }
  });
});
