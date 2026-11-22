import { describe, it, expect, afterEach } from 'vitest';
import i18n from './i18n';

const en = 'Hello {{name}}';
describe('i18n English fallback', () => {
  afterEach(() => { i18n.changeLanguage('en'); });
  it('AC1 missing key, AC2 empty, AC3 null fall back to English; EC4 interpolation kept', async () => {
    i18n.addResourceBundle('en', 'translation', { t: { greet: en } }, true, true);
    i18n.addResourceBundle('de', 'translation', { t: { empty: '', nul: null, greetEmpty: '', greetNull: null } }, true, true);
    i18n.addResourceBundle('en', 'translation', { t: { empty: 'E', nul: 'N', missing: 'M', greetEmpty: en, greetNull: en } }, true, true);
    await i18n.changeLanguage('de');
    expect(i18n.t('t.missing')).toBe('M');
    expect(i18n.t('t.empty')).toBe('E');
    expect(i18n.t('t.nul')).toBe('N');
    expect(i18n.t('t.greetEmpty', { name: 'Ann' })).toBe('Hello Ann');
    expect(i18n.t('t.greetNull', { name: 'Bob' })).toBe('Hello Bob');
  });
});

// Key parity (ROUT-717, supersedes the ROUT-237 fixed list): every leaf key of en.json
// must be a string in every locale; untranslated locales carry the English text.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
describe('locale key parity', () => {
  const dir = join(__dirname, 'locales');
  const leaves = (o: unknown, p = ''): string[] =>
    o && typeof o === 'object' ? Object.entries(o).flatMap(([k, v]) => leaves(v, p + k + '.')) : [p.slice(0, -1)];
  const read = (f: string) => JSON.parse(readFileSync(join(dir, f), 'utf-8'));
  const keys = leaves(read('en.json'));
  for (const file of readdirSync(dir).filter(f => f.endsWith('.json') && f !== 'en.json')) {
    it(`${file} defines every en.json key`, () => {
      const data = read(file);
      const missing = keys.filter(k => typeof k.split('.').reduce<unknown>((o, p) => (o as Record<string, unknown> | undefined)?.[p], data) !== 'string');
      expect(missing).toEqual([]);
    });
  }
});

// ROUT-844: the Italian Rewrite tab must be translated (no value identical to English).
describe('it.json routers.rewrite translated', () => {
  const read = (f: string) => JSON.parse(readFileSync(join(__dirname, 'locales', f), 'utf-8')).routers.rewrite;
  const flat = (o: unknown, p = ''): [string, string][] =>
    typeof o === 'string' ? [[p, o]] : Object.entries(o as object).flatMap(([k, v]) => flat(v, p + k + '.'));
  it('no identical strings', () => {
    const it = Object.fromEntries(flat(read('it.json')));
    // "Streaming" is the same word in both languages
    const same = flat(read('en.json')).filter(([k, v]) => it[k] === v && v !== 'Streaming').map(([k]) => k);
    expect(same).toEqual([]);
  });
});
