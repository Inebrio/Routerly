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

// Key parity for the keys introduced by the passthrough exceptions rework (ROUT-237):
// every locale must define them (non-translated locales carry the English text).
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
describe('locale key parity — passthrough exceptions', () => {
  const dir = join(__dirname, 'locales');
  const required = [
    'common.sortable.drag', 'common.sortable.moveUp', 'common.sortable.moveDown',
    'routers.routing.exceptions.rank', 'routers.routing.exceptions.kindExact', 'routers.routing.exceptions.kindPattern',
    'routers.routing.exceptions.matchHelp', 'routers.routing.exceptions.readOnly',
    'routers.routing.exceptions.errors.targetStale', 'routers.routing.exceptions.errors.targetRequired', 'routers.routing.exceptions.errors.fix',
  ];
  for (const file of readdirSync(dir).filter(f => f.endsWith('.json'))) {
    it(`${file} defines them`, () => {
      const data = JSON.parse(readFileSync(join(dir, file), 'utf-8'));
      for (const key of required) {
        const v = key.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], data);
        expect(typeof v, `${file}: ${key}`).toBe('string');
      }
    });
  }
});
