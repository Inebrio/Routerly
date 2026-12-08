import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { matchBrowserLanguage, isSupportedLanguage, SUPPORTED_LANGUAGES } from './languages';
import { SUPPORTED_LANGUAGE_CODES } from '@routerly/shared';

describe('matchBrowserLanguage', () => {
  it('AC5 supported primary subtag', () => {
    expect(matchBrowserLanguage(['de-AT'])).toBe('de');
    expect(matchBrowserLanguage(['en-US'])).toBe('en');
  });
  it('AC8 pt-BR vs other Portuguese', () => {
    expect(matchBrowserLanguage(['pt-BR'])).toBe('pt-BR');
    expect(matchBrowserLanguage(['pt-PT'])).toBe('pt');
    expect(matchBrowserLanguage(['pt'])).toBe('pt');
    expect(matchBrowserLanguage(['pt-AO'])).toBe('pt');
  });
  it('AC9 every Chinese variant maps to zh', () => {
    for (const t of ['zh', 'zh-CN', 'zh-TW', 'zh-HK', 'zh-Hant', 'zh-Hans-CN']) expect(matchBrowserLanguage([t])).toBe('zh');
  });
  it('EC1 first supported tag wins', () => {
    expect(matchBrowserLanguage(['xx-YY', 'fr-CA', 'de'])).toBe('fr');
  });
  it('EC2 casing and underscore', () => {
    expect(matchBrowserLanguage(['pt_br'])).toBe('pt-BR');
    expect(matchBrowserLanguage(['PT-br'])).toBe('pt-BR');
    expect(matchBrowserLanguage(['ZH_tw'])).toBe('zh');
  });
  it('null when nothing matches or list empty', () => {
    expect(matchBrowserLanguage(['xx'])).toBeNull();
    expect(matchBrowserLanguage([])).toBeNull();
  });
  it('isSupportedLanguage', () => {
    expect(isSupportedLanguage('pt-BR')).toBe(true);
    expect(isSupportedLanguage('xx')).toBe(false);
  });
});

describe('web provider instructions (ROUT-289)', () => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  it.each(files)('%s has current sessionKey hints and no stale sid01', (f) => {
    const w = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).common.connectionFields.webProvider;
    expect(w.anthropicInstructions).toContain('sk-ant-sid');
    expect(w.anthropicInstructions).toContain('Storage');
    expect(w.sessionTokenPlaceholder).toContain('sk-ant-sid');
    expect(JSON.stringify(w)).not.toContain('sid01');
    expect(w.openaiInstructions).not.toMatch(/24/);
  });
});

describe('router dashboard plural keys (ROUT-513)', () => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  it.each(files)('%s has errorsAndBlocked plural keys', (f) => {
    const s = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).routers.dashboard.stats;
    expect(s.errorsAndBlocked_one).toBeTruthy();
    expect(s.errorsAndBlocked_other).toBeTruthy();
  });
});

describe('call configuration strings (ROUT-306)', () => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const load = (f: string) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as Record<string, unknown>;
  const flat = (o: unknown, p = ''): Record<string, string> =>
    Object.entries(o as Record<string, unknown>).reduce<Record<string, string>>((acc, [k, v]) =>
      typeof v === 'object' && v !== null ? { ...acc, ...flat(v, `${p}${k}.`) } : { ...acc, [`${p}${k}`]: String(v) }, {});
  const pick = (m: Record<string, string>) =>
    Object.fromEntries(Object.entries(m).filter(([k]) => /^(callConfig|triState)\./.test(k) || k === 'common.clear' || k.startsWith('models.form.capabilities.')));
  const en = pick(flat(load('en.json')));
  const others = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && f !== 'en.json');

  it.each(others)('%s has every key and does not just copy the English text', (f) => {
    const loc = pick(flat(load(f)));
    expect(Object.keys(en).filter((k) => !(k in loc))).toEqual([]);
    const copied = Object.keys(en).filter((k) => loc[k] === en[k]);
    expect(copied.length).toBeLessThan(Object.keys(en).length * 0.5);
  });
});

describe('shared pagination strings (ROUT-855)', () => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const load = (f: string) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  const en = load('en.json');
  const others = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && f !== 'en.json');

  it.each(others)('%s translates Previous, Next and the request total', (f) => {
    const loc = load(f);
    expect(loc.common.pagination.previous).not.toBe(en.common.pagination.previous);
    expect(loc.common.pagination.next).not.toBe(en.common.pagination.next);
    expect(loc.timeline.pagination.total).not.toBe(en.timeline.pagination.total);
    expect(loc.timeline.pagination.total).toContain('{{count}}');
  });
});

describe('SUPPORTED_LANGUAGES and the service (ROUT-633)', () => {
  it('lists exactly the codes the service accepts as defaultLanguage', () => {
    expect(SUPPORTED_LANGUAGES.map(l => l.code).sort()).toEqual([...SUPPORTED_LANGUAGE_CODES].sort());
  });
});

// ROUT-1138: the quota rate event in a channel's event picker carries the name of the router switch that turns it on.
describe('quota rate alert name', () => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.json'))) {
    it(`${file}: event label ends with the switch label`, () => {
      const d = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      expect(d.settings.notifications.events.quotaRateExceeded.endsWith(d.routers.general.form.usageAlerts.rateToggle)).toBe(true);
    });
  }
});
