import { describe, it, expect, afterEach } from 'vitest';
import i18n from './i18n';
import { ROUTING_POLICY_TYPES } from '@routerly/shared';
import { sentenceCaseViolations } from './sentence-case';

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

// ROUT-841: the Call settings tab must be fully translated. Every key under callConfig., routers.callConfig. and the
// tab name differs from English in every locale. No single-word exemption (that is what let "Saved" and "Preview"
// through): a text that is really the same in a language goes in SAME_AS_ENGLISH with its reason.
describe('Call settings translated in every locale', () => {
  const dir = join(__dirname, 'locales');
  const flat = (o: unknown, p = ''): [string, string][] =>
    typeof o === 'string' ? [[p, o]] : Object.entries(o as object).flatMap(([k, v]) => flat(v, p ? `${p}.${k}` : k));
  const inScope = (k: string) => k.startsWith('callConfig.') || k.startsWith('routers.callConfig.') || k === 'routers.layout.tabs.callConfig';
  const read = (f: string) => Object.fromEntries(flat(JSON.parse(readFileSync(join(dir, f), 'utf-8'))));
  const en = Object.entries(read('en.json')).filter(([k]) => inScope(k));
  /** Keys identical to English in every locale: "router" is the product term Router (DO_NOT_TRANSLATE in scripts/i18n-translate.mjs). */
  const PRODUCT_TERMS = ['callConfig.trace.source.router'];
  /** locale -> keys whose text is the same word in that language. */
  const SAME_AS_ENGLISH: Record<string, string[]> = {
    // "Model" is the native word in these languages.
    ...Object.fromEntries(['az', 'cs', 'da', 'id', 'ms', 'nl', 'pl', 'ro', 'sk', 'tr'].map(c => [c, ['callConfig.policies.model']])),
    de: ['callConfig.preview.outputTokensPlaceholder'], // "optional"
    es: ['callConfig.trace.no'], // "no"
    it: ['callConfig.trace.no'], // "no"
    fr: ['callConfig.setting.effort', 'callConfig.trace.messages'], // "Effort", "Messages"
  };
  for (const file of readdirSync(dir).filter(f => f.endsWith('.json') && f !== 'en.json')) {
    const code = file.replace(/\.json$/, '');
    it(`${code}: no Call settings text left in English`, () => {
      const loc = read(file);
      const allowed = new Set([...PRODUCT_TERMS, ...(SAME_AS_ENGLISH[code] ?? [])]);
      expect(en.filter(([k, v]) => loc[k] === v && !allowed.has(k)).map(([k]) => k)).toEqual([]);
    });
  }
});

// ROUT-1344 and ROUT-1307 (experiments): the clone texts (page, notice, buttons) are translated in every locale; a text really the same goes in SAME_AS_ENGLISH.
describe('ROUT-1344 clone texts translated in every locale', () => {
  const dir = join(__dirname, 'locales');
  const flat = (o: unknown, p = ''): [string, string][] =>
    typeof o === 'string' ? [[p, o]] : Object.entries(o as object).flatMap(([k, v]) => flat(v, p ? `${p}.${k}` : k));
  const read = (f: string) => Object.fromEntries(flat(JSON.parse(readFileSync(join(dir, f), 'utf-8'))));
  const inScope = (k: string) => k.startsWith('clone.') || k.startsWith('routers.clone.') || k.startsWith('experiments.clone.') || k === 'routers.list.cloneRouter';
  const en = Object.entries(read('en.json')).filter(([k]) => inScope(k));
  for (const file of readdirSync(dir).filter(f => f.endsWith('.json') && f !== 'en.json')) {
    const code = file.replace(/\.json$/, '');
    it(`${code}: no clone text left in English`, () => {
      const loc = read(file);
      expect(en.filter(([k, v]) => loc[k] === v && !(code === 'de' && k === 'clone.nameLabel')).map(([k]) => k)).toEqual([]); // German "Name"
    });
  }
});

// ROUT-864 (and ROUT-1071, the two router inhibitions): same model during tool use, and the profile pages (built-in names, per-kind
// sentences, summary) are translated in every locale. A text really identical in a language goes in SAME_AS_ENGLISH.
describe('ROUT-864 texts translated in every locale', () => {
  const dir = join(__dirname, 'locales');
  const flat = (o: unknown, p = ''): [string, string][] =>
    typeof o === 'string' ? [[p, o]] : Object.entries(o as object).flatMap(([k, v]) => flat(v, p ? `${p}.${k}` : k));
  const read = (f: string) => Object.fromEntries(flat(JSON.parse(readFileSync(join(dir, f), 'utf-8'))));
  const inScope = (k: string) =>
    /^routers\.general\.form\.(keepModelInToolLoop|inhibitCacheRewrites|inhibitCostlierModels)/.test(k) ||
    k.startsWith('common.trace.toolLoop.') ||
    // ROUT-1222: accessory requests rule (General tab, trace, call summary).
    k.startsWith('routers.general.form.auxiliary') ||
    /^common\.trace\.auxiliary\.(first|reason|served|servedBy|preferred|leftOut|notValid)/.test(k) ||
    k === 'usage.summary.reason.auxiliary_request' ||
    /^profiles\.(builtinLabels|builtinDescriptions|list\.newProfile|list\.empty|list\.summary|form\.newProfileTitle)\./.test(k) ||
    k === 'profiles.form.assignHint';
  const en = Object.entries(read('en.json')).filter(([k]) => inScope(k));
  /** locale -> keys whose text is the same word in that language. */
  const SAME_AS_ENGLISH: Record<string, string[]> = Object.fromEntries(
    // "Offline" is the native word in these languages.
    ['cs', 'da', 'de', 'fi', 'hu', 'it', 'nl', 'pl', 'sk', 'sv'].map(c => [c, ['profiles.builtinLabels.offline']]));
  // Filipino keeps these tech terms in English ("+ subscription" is the loanword, as in "Kasama sa subscription").
  SAME_AS_ENGLISH.fil = ['profiles.builtinLabels.security-injection', 'profiles.builtinLabels.security-pii', 'common.cost.plusSubscription'];
  for (const file of readdirSync(dir).filter(f => f.endsWith('.json') && f !== 'en.json')) {
    const code = file.replace(/\.json$/, '');
    it(`${code}: no text left in English, no old interpolated keys`, () => {
      const loc = read(file);
      const allowed = new Set(SAME_AS_ENGLISH[code] ?? []);
      expect(en.filter(([k, v]) => loc[k] === v && !allowed.has(k)).map(([k]) => k)).toEqual([]);
      expect(en.filter(([k]) => typeof loc[k] !== 'string').map(([k]) => k)).toEqual([]);
      expect(Object.entries(loc).filter(([k, v]) => k.startsWith('profiles.') && /\{\{(kind|article)\}\}/.test(v)).map(([k]) => k)).toEqual([]);
    });
  }
  it('it: one term for policy', () => {
    expect(Object.values(read('it.json')).filter(v => /politic[ah]e?/i.test(v))).toEqual([]);
  });
});

// ROUT-1245: the history storage block and the data loss confirmation are translated in every locale.
describe('History storage texts translated in every locale', () => {
  const dir = join(__dirname, 'locales');
  const flat = (o: unknown, p = ''): [string, string][] =>
    typeof o === 'string' ? [[p, o]] : Object.entries(o as object).flatMap(([k, v]) => flat(v, p ? `${p}.${k}` : k));
  const read = (f: string) => Object.fromEntries(flat(JSON.parse(readFileSync(join(dir, f), 'utf-8'))));
  const inScope = (k: string) => k.startsWith('settings.general.storage.') || k === 'audit.undo.confirmDataLossButton';
  const en = Object.entries(read('en.json')).filter(([k]) => inScope(k));
  /** "record" is the native word in these languages. */
  const SAME_AS_ENGLISH: Record<string, string[]> = {
    it: ['settings.general.storage.records_one'],
    fil: ['settings.general.storage.records_one'],
    nl: ['settings.general.storage.records_one', 'settings.general.storage.records_other'],
  };
  it('en has the texts', () => expect(en.length).toBeGreaterThan(15));
  for (const file of readdirSync(dir).filter(f => f.endsWith('.json') && f !== 'en.json')) {
    const code = file.replace(/\.json$/, '');
    it(`${code}: no history storage text left in English`, () => {
      const loc = read(file);
      const allowed = new Set(SAME_AS_ENGLISH[code] ?? []);
      expect(en.filter(([k, v]) => loc[k] === v && !allowed.has(k)).map(([k]) => k)).toEqual([]);
      expect(en.filter(([k]) => typeof loc[k] !== 'string').map(([k]) => k)).toEqual([]);
    });
  }
});

// ROUT-866: the Compactor tab (routers.compactor.*) is translated in every locale, no removed keys left.
describe('Compactor tab translated in every locale', () => {
  const dir = join(__dirname, 'locales');
  const flat = (o: unknown, p = ''): [string, string][] =>
    typeof o === 'string' ? [[p, o]] : Object.entries(o as object).flatMap(([k, v]) => flat(v, p ? `${p}.${k}` : k));
  const read = (f: string) => Object.fromEntries(flat(JSON.parse(readFileSync(join(dir, f), 'utf-8'))));
  const inScope = (k: string) => k.startsWith('routers.compactor.');
  const en = Object.entries(read('en.json')).filter(([k]) => inScope(k));
  /** locale -> keys whose text is the same word in that language. */
  const SAME_AS_ENGLISH: Record<string, string[]> = {
    // "auto" is the native word in these languages.
    ...Object.fromEntries(['cs', 'da', 'de', 'es', 'fi', 'fr', 'hu', 'it', 'ms', 'nl', 'no', 'pl', 'pt', 'pt-BR', 'ro', 'sk', 'sv'].map(c => [c, ['routers.compactor.policies.keepAuto']])),
  };
  /** "Compactor" is the product's module name (DO_NOT_TRANSLATE-like), kept where the language has no better word. */
  const PRODUCT_TERMS = ['routers.compactor.title'];
  it('removed keys are gone from English', () => {
    expect(en.map(([k]) => k).filter(k => /\.(classes|classesNote|classHints\..*|sections\..*|policies\.(add|remove|empty))$/.test(k))).toEqual([]);
  });
  for (const file of readdirSync(dir).filter(f => f.endsWith('.json') && f !== 'en.json')) {
    const code = file.replace(/\.json$/, '');
    it(`${code}: no Compactor text left in English`, () => {
      const loc = read(file);
      const allowed = new Set([...PRODUCT_TERMS, ...(SAME_AS_ENGLISH[code] ?? [])]);
      expect(en.filter(([k, v]) => loc[k] === v && !allowed.has(k)).map(([k]) => k)).toEqual([]);
      expect(Object.keys(loc).filter(k => inScope(k) && !en.some(([e]) => e === k))).toEqual([]);
    });
  }
});

// ROUT-894: a policy type the service knows must never reach the screen as a raw key,
// even before the editor has a form for it.
describe('every routing policy type has a name and a description', () => {
  const policies = JSON.parse(readFileSync(join(__dirname, 'locales', 'en.json'), 'utf-8')).common.routingPolicies;
  it.each([...ROUTING_POLICY_TYPES])('%s', type => {
    expect(policies.labels[type]).toBeTruthy();
    expect(policies.descriptions[type]).toBeTruthy();
  });
});

// ROUT-918, ROUT-919, ROUT-920: names and texts are sentence case in every language but German.
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Per-locale names whose capital the grammar requires: id 'Anda' (polite form), hu 'Ön' (polite form), vi 'Viet Nam'. */
export const SENTENCE_CASE_LOCALE_ALLOWED: Record<string, string[]> = {
  id: ['Anda'],
  hu: ['Ön'],
  vi: ['Viet Nam'],
  // Finnish inflects the brand names (ROUT-626).
  fi: ['Keycloakilla', 'Googlella', 'Windowsissa'],
};
/** Keys whose whole value is exempt: third-party menus and labels quoted as they appear in their product, and
 *  example input. The test fails when one of them no longer exists. */
export const SENTENCE_CASE_EXEMPT_KEYS = [
  'settings.integrations.fields.datadog.description',
  'settings.integrations.fields.grafana.description',
  'settings.integrations.fields.grafana.apiKeyHint',
  'common.mcpClientGuide.hints.cline',
  'common.connectionFields.webProvider.anthropicInstructions',
  'profile.security.tfa.setup.step1',
  'profile.security.tfa.setup.step2',
  'common.routingPolicies.intentNamesHint',
  // Product name of the third party (Teams "Incoming Webhook").
  'settings.notifications.providers.teams.description',
  // Registration steps quote the menus of the identity provider console (ROUT-626).
  ...['microsoft', 'google', 'keycloak', 'okta', 'cognito', 'azure-b2c', 'github', 'oidc', 'oauth2'].map(t => `access.type.${t}.register`),
];
/** Names that are written one way only, in every language. A different casing is a defect, also when it is not Title Case. */
const FIXED_CASE_NAMES = [
  'Routerly', 'Claude Code', 'Claude Desktop', 'Claude Pro', 'ChatGPT Plus', 'Application Support', 'Microsoft Teams',
  'Grafana Cloud', 'Google Authenticator', 'LM Studio', 'PagerDuty', 'OpenAI', 'Anthropic', 'Ollama',
];
/** Names whose casing differs from FIXED_CASE_NAMES. Code, URLs, paths, ids and placeholders are not prose. */
export function miscasedNames(value: string): string[] {
  const prose = value
    .replace(/<code>[\s\S]*?<\/code>/g, ' ')
    .replace(/routerly (?:service|--)[a-z -]*/g, ' ') // the CLI command is lowercase
    .replace(/`[^`]*`|\{\{[^}]*\}\}|\$t\([^)]*\)|<[^>]+>|https?:\/\/\S+/g, ' ');
  return FIXED_CASE_NAMES.flatMap(name => (prose.match(new RegExp(`(?<![A-Za-z0-9_.@-])${escapeRe(name)}(?![A-Za-z0-9_@/-]|\\.[a-z])`, 'giu')) ?? [])
    // a single word all in lower case is a technical id (package, command), not the name
    .filter(found => found !== name && (name.includes(' ') || found !== found.toLowerCase())));
}
/** Page or tab names as a locale writes them mid-sentence (inflected, suffixed or in English). Exempt only where the
 *  English value refers to a page with $t, and each form must still be there: lowering one fails the test. */
const PAGE_MENTIONS: Record<string, string[]> = {
  ar: [],
  az: ['Yönləndirmə', 'İstifadədə'],
  bg: ['Маршрутизиране'],
  bn: ['Models-এ', 'Settings-এ'],
  cs: ['Models', 'Modelech', 'Směrování'],
  da: ['Models', 'Routing'],
  es: ['Enrutamiento'],
  fi: ['Models', 'Reititys-välilehdellä', 'Asetuksissa'],
  fil: ['Mga Setting', 'Mga Modelo', 'Mga Koneksyon', 'Mga Router', 'Mga Model', 'Mga Profile', 'Profiles', 'Routing', 'Connections', 'Routers', 'Models', 'Settings'],
  fr: ['Routage'],
  hi: ['Settings'],
  hu: ['Útválasztás'],
  id: ['Routing'],
  ms: ['Routing'],
  nl: ['Models'],
  no: ['Ruting-fanen'],
  pl: ['Modelach', 'Profili', 'Routing'],
  'pt-BR': ['Roteamento'],
  pt: ['Encaminhamento'],
  ro: ['Rutare'],
  ru: ['Routers', 'Models', 'Песочнице', 'Использовании'],
  sk: ['Models', 'Modeloch', 'Smerovanie'],
  sw: ['Njia'],
  th: ['Models'],
  tr: ['Yönlendirme', 'Oyun alanı'],
  uk: ['Profiles', 'Routing', 'Connections', 'Models', 'Використанні'],
  ur: ['Profiles', 'Routing', 'Connections', 'Routers', 'Settings'],
  vi: ['Models', 'Định'],
};
const PAGE_REF_RE = /\$t\((?:app\.nav|routers\.layout\.tabs)\./;
/** A page name quoted mid-sentence keeps the casing of its navigation label: where English uses $t(app.nav.x), the
 *  locale's own label is removed before the check, and so is the text of the models/usage page links. */
function withoutPageNames(key: string, value: string, english: string, nav: Record<string, string>, mentions: string[]): string {
  let s = value.replace(/<(usage|models)Link>[^<]*<\/\1Link>/g, ' ');
  if (key === 'common.emptyDashboard.openUsage') s = s.replace('Usage', ' ');
  // untranslated English strings write the label as English does, so the English label goes too
  for (const [, page] of english.matchAll(/\$t\((?:app\.nav|routers\.layout\.tabs)\.(\w+)\)/g)) {
    for (const label of [nav[page!], page![0]!.toUpperCase() + page!.slice(1)]) if (label) s = s.split(label).join(' ');
  }
  if (PAGE_REF_RE.test(english)) for (const m of mentions) s = s.split(m).join(' ');
  return s;
}
function flattenStrings(o: Record<string, unknown>, prefix = '', out: Record<string, string> = {}): Record<string, string> {
  for (const [k, v] of Object.entries(o)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object') flattenStrings(v as Record<string, unknown>, key, out);
    else if (typeof v === 'string') out[key] = v;
  }
  return out;
}

describe('ROUT-919 sentence case in English and Italian', () => {
  it('the checker fails Title Case and passes sentence case, brands, acronyms and symbols', () => {
    for (const bad of ['Save Changes', '+ Add Policy', 'Impostazioni Avanzate', 'Two-Factor Authentication', 'ID Chiave', 'Model Preference Policy', 'Quota-First', 'Provider – Rate Limited']) {
      expect(sentenceCaseViolations(bad), bad).not.toEqual([]);
    }
    for (const good of ['Model preference policy', 'Quota-first policy', 'Claude Code settings', 'OpenAI API key', '● Live', 'Provider – rate limited', '🚧 Beta', 'Settings › General', 'English cinema', 'Replace लागू। Extend लागू', 'منتخب کریں۔ Snippet', 'حذف شود؟ Router', '保存。 Next']) {
      expect(sentenceCaseViolations(good), good).toEqual([]);
    }
  });
  // ROUT-920: every locale except German. German capitalises all nouns, so its check is a manual review (HANDOFF).
  for (const file of readdirSync(join(__dirname, 'locales')).filter(f => f.endsWith('.json') && f !== 'de.json')) {
    const code = file.replace(/\.json$/, '');
    it(`${code}: no value is in Title Case outside the allowlist and the exempt keys`, () => {
      const strings = flattenStrings(JSON.parse(readFileSync(join(__dirname, 'locales', file), 'utf-8')));
      const en = flattenStrings(JSON.parse(readFileSync(join(__dirname, 'locales', 'en.json'), 'utf-8')));
      const nav = Object.fromEntries(Object.entries(strings).filter(([k]) => k.startsWith('app.nav.')).map(([k, v]) => [k.slice('app.nav.'.length), v]));
      const found = Object.entries(strings)
        .filter(([key]) => !SENTENCE_CASE_EXEMPT_KEYS.includes(key))
        .flatMap(([key, value]) => sentenceCaseViolations(withoutPageNames(key, value, en[key] ?? '', nav, PAGE_MENTIONS[code] ?? []), code === 'en' || code === 'it' ? undefined : SENTENCE_CASE_LOCALE_ALLOWED[code] ?? []).map(word => `${key}: ${value} -> ${word}`));
      expect(found).toEqual([]);
      const refs = Object.entries(strings).filter(([key]) => PAGE_REF_RE.test(en[key] ?? '')).map(([, value]) => value);
      expect((PAGE_MENTIONS[code] ?? []).filter(m => !refs.some(v => v.includes(m)))).toEqual([]);
    });
  }
  it('the name checker fails a fixed name written with another casing, and ignores code and URLs', () => {
    for (const bad of ['Claude code', 'Claude desktop', 'ChatGPT plus', 'Library/Application support']) expect(miscasedNames(bad), bad).not.toEqual([]);
    expect(miscasedNames('Claude Code, routerly service configure, <code>claude desktop</code>, https://api.anthropic.com, claude-desktop')).toEqual([]);
  });
  for (const file of readdirSync(join(__dirname, 'locales')).filter(f => f.endsWith('.json'))) {
    it(`${file}: product names keep their casing`, () => {
      const strings = flattenStrings(JSON.parse(readFileSync(join(__dirname, 'locales', file), 'utf-8')));
      expect(Object.entries(strings).flatMap(([key, value]) => miscasedNames(value).map(name => `${key}: ${name}`))).toEqual([]);
    });
  }
  it('the exempt keys exist in English, so a removed key does not leave an exemption behind', () => {
    const en = flattenStrings(JSON.parse(readFileSync(join(__dirname, 'locales', 'en.json'), 'utf-8')));
    expect(SENTENCE_CASE_EXEMPT_KEYS.filter(k => !(k in en))).toEqual([]);
  });
});

describe('ROUT-919 nested names resolve in every locale', () => {
  it('every $t(key) reference in every locale points to an existing key, and resolves to text', () => {
    for (const file of readdirSync(join(__dirname, 'locales')).filter(f => f.endsWith('.json'))) {
      const code = file.replace(/\.json$/, '');
      const strings = flattenStrings(JSON.parse(readFileSync(join(__dirname, 'locales', file), 'utf-8')));
      const t = i18n.getFixedT(code);
      for (const [key, value] of Object.entries(strings)) {
        for (const [, ref = ""] of value.matchAll(/\$t\(([^)]+)\)/g)) {
          expect(ref in strings, `${code} ${key} -> ${ref}`).toBe(true);
        }
        if (value.includes('$t(')) expect(t(key), `${code} ${key}`).not.toContain('$t(');
      }
    }
  });
});

describe('ROUT-918 policy names in sentence case', () => {
  it('the checker fails Title Case and passes sentence case, brands and acronyms', () => {
    expect(sentenceCaseViolations('Model Preference Policy')).not.toEqual([]);
    expect(sentenceCaseViolations('Quota-First')).not.toEqual([]);
    expect(sentenceCaseViolations('Model preference policy')).toEqual([]);
    expect(sentenceCaseViolations('Quota-first policy')).toEqual([]);
    expect(sentenceCaseViolations('Claude Code settings')).toEqual([]);
    expect(sentenceCaseViolations('OpenAI API key')).toEqual([]);
  });
  for (const code of ['en', 'it']) {
    it(`${code}: routing policy, security rule and PII names are sentence case`, () => {
      const c = JSON.parse(readFileSync(join(__dirname, 'locales', `${code}.json`), 'utf-8')).common;
      const names = [...Object.values(c.routingPolicies.labels), ...Object.values(c.securityRules.ruleType), ...Object.values(c.securityRules.piiEntity)] as string[];
      expect(names.flatMap(v => sentenceCaseViolations(v).map(w => `${v} -> ${w}`))).toEqual([]);
    });
  }
  it('every locale: one key per policy name, no trace copy left', () => {
    for (const file of readdirSync(join(__dirname, 'locales')).filter(f => f.endsWith('.json'))) {
      const c = JSON.parse(readFileSync(join(__dirname, 'locales', file), 'utf-8')).common;
      expect(c.trace?.policyType, file).toBeUndefined();
      expect(c.trace?.quota?.title, file).toBeUndefined();
    }
  });
  it('every locale: the policy name placeholders in texts resolve to a name, never a raw $t( key', () => {
    const keys = ['routers.general.form.quotaPriorityHint', 'connections.form.quota.freeWindowHint', 'profiles.form.fallbackStrategy.options.retry-after-cooldown.description', 'privacy.eligibility.role.decision-policy'];
    for (const file of readdirSync(join(__dirname, 'locales')).filter(f => f.endsWith('.json'))) {
      const code = file.replace(/\.json$/, '');
      const t = i18n.getFixedT(code);
      for (const k of keys) expect(t(k), `${code} ${k}`).not.toContain('$t(');
      expect(t('privacy.eligibility.role.semantic-intent'), code).toBe(t('common.routingPolicies.labels.semantic-intent'));
    }
  });
  it('every locale: sentences that list policies or roles name them from their keys', () => {
    const P = 'common.routingPolicies.labels.';
    const R = 'privacy.eligibility.role.';
    const lists: Record<string, string[]> = {
      'common.rankingAlgorithm.options.decision-model.orchestratorDescription': ['health', 'rate-limit', 'fairness', 'performance', 'budget-remaining'].map(x => P + x),
      'privacy.eligibility.otherExcluded': [R + 'routing-llm', R + 'guardrail', R + 'semantic-intent'],
    };
    for (const file of readdirSync(join(__dirname, 'locales')).filter(f => f.endsWith('.json'))) {
      const code = file.replace(/\.json$/, '');
      const raw = JSON.parse(readFileSync(join(__dirname, 'locales', file), 'utf-8'));
      const t = i18n.getFixedT(code);
      for (const [key, refs] of Object.entries(lists)) {
        const rawText = key.split('.').reduce((o, k) => o?.[k], raw) as string;
        const text = t(key, { count: 2 });
        expect(text, `${code} ${key}`).not.toContain('$t(');
        for (const ref of refs) {
          expect(rawText, `${code} ${key} ${ref}`).toContain(`$t(${ref})`);
          expect(text, `${code} ${key} ${ref}`).toContain(t(ref));
        }
      }
    }
  });
  it('every locale: the orchestrator hint names all five orchestrator policies from their keys, and the compactor error names its policy', () => {
    const types = ['health', 'rate-limit', 'fairness', 'performance', 'budget-remaining'];
    for (const file of readdirSync(join(__dirname, 'locales')).filter(f => f.endsWith('.json'))) {
      const code = file.replace(/\.json$/, '');
      const raw = JSON.parse(readFileSync(join(__dirname, 'locales', file), 'utf-8'));
      const t = i18n.getFixedT(code);
      const hint = t('routers.orchestrator.routingPoliciesHint');
      expect(hint, code).not.toContain('$t(');
      for (const type of types) {
        expect(raw.routers.orchestrator.routingPoliciesHint, `${code} ${type}`).toContain(`$t(common.routingPolicies.labels.${type})`);
        expect(hint, `${code} ${type}`).toContain(t(`common.routingPolicies.labels.${type}`));
      }
      expect(raw.routers.compactor.errors.summaryModelRequired, code).toContain('$t(routers.compactor.policy.llm-summary.label)');
      expect(t('routers.compactor.errors.summaryModelRequired'), code).toContain(t('routers.compactor.policy.llm-summary.label'));
    }
  });
});

// ROUT-896: the decision policy, its modes, the Routing tab and the Prompt definition field are
// each named once; every other text refers to that key.
describe('decision policy names come from their keys', () => {
  const NAME = 'common.routingPolicies.labels.decision';
  const MODES = ['common.routingPolicies.settings.modeModels', 'common.routingPolicies.settings.modeIntents'];
  const D = 'common.routingPolicies.decision.';
  const refs: Record<string, string[]> = {
    [`${D}intentsHint`]: ['routers.layout.tabs.routing'],
    [`${D}guidanceHint`]: ['routers.layout.tabs.routing', 'routers.routing.targetModels.promptDefinition'],
    [`${D}errors.mode`]: [NAME, ...MODES],
    [`${D}errors.model`]: [NAME],
    [`${D}errors.intents`]: [NAME],
    [`${D}errors.other`]: [NAME],
    'common.routingPolicies.descriptions.decision': MODES,
  };
  for (const file of readdirSync(join(__dirname, 'locales')).filter(f => f.endsWith('.json'))) {
    it(file, () => {
      const raw = JSON.parse(readFileSync(join(__dirname, 'locales', file), 'utf-8'));
      for (const [key, wanted] of Object.entries(refs)) {
        const text = key.split('.').reduce((o, k) => o?.[k], raw) as string;
        for (const ref of wanted) expect(text, `${key} ${ref}`).toContain(`$t(${ref})`);
      }
    });
  }
});

// ROUT-1068: the prompt cache texts (steps editor, trace, preview) are translated in every locale.
describe('ROUT-1068 prompt cache texts translated in every locale', () => {
  const dir = join(__dirname, 'locales');
  const flat = (o: unknown, p = ''): [string, string][] =>
    typeof o === 'string' ? [[p, o]] : Object.entries(o as object).flatMap(([k, v]) => flat(v, p ? `${p}.${k}` : k));
  const read = (f: string) => Object.fromEntries(flat(JSON.parse(readFileSync(join(dir, f), 'utf-8'))));
  const en = Object.entries(read('en.json')).filter(([k]) =>
    /^common\.(optimizerSteps\.cache|trace\.optimizerCache\.|trace\.optimizerReason\.)|^routers\.optimizer\.preview\.skipPromptCache$/.test(k));
  for (const file of readdirSync(dir).filter(f => f.endsWith('.json') && f !== 'en.json')) {
    it(`${file}: no prompt cache text left in English`, () => {
      const loc = read(file);
      expect(en).toHaveLength(17);
      expect(en.filter(([k, v]) => loc[k] === v).map(([k]) => k)).toEqual([]);
    });
  }
});

// ROUT-1051: the two router limits are twin rows. Both explain the switch from its on state, so the
// text under a switch that is on never opens with what happens when it is off.
describe('ROUT-1051 router limit hints open with the on state in every locale', () => {
  const dir = join(__dirname, 'locales');
  const opening = (hint: string) => hint.split(/[:：]/)[0]!.trim();
  for (const file of readdirSync(dir).filter(f => f.endsWith('.json'))) {
    it(file, () => {
      const form = JSON.parse(readFileSync(join(dir, file), 'utf-8')).routers.general.form;
      expect(opening(form.inhibitCacheRewritesHint)).toBe(opening(form.inhibitCostlierModelsHint));
    });
  }
});

// ROUT-1226: the explained empty window of the experiment Metrics tab is translated in every locale.
describe('ROUT-1226 experiment metrics empty window translated in every locale', () => {
  const dir = join(__dirname, 'locales');
  const flat = (o: unknown, p = ''): [string, string][] =>
    typeof o === 'string' ? [[p, o]] : Object.entries(o as object).flatMap(([k, v]) => flat(v, p ? `${p}.${k}` : k));
  const read = (f: string) => Object.fromEntries(flat(JSON.parse(readFileSync(join(dir, f), 'utf-8'))));
  const en = Object.entries(read('en.json')).filter(([k]) =>
    k === 'experiments.metrics.countingRule' || k.startsWith('experiments.metrics.emptyWindow.'));
  it('en: five texts, sentence case', () => {
    expect(en).toHaveLength(5);
    expect(en.flatMap(([, v]) => sentenceCaseViolations(v))).toEqual([]);
  });
  for (const file of readdirSync(dir).filter(f => f.endsWith('.json') && f !== 'en.json')) {
    it(`${file}: no text left in English, count kept`, () => {
      const loc = read(file);
      expect(en.filter(([k, v]) => loc[k] === v || typeof loc[k] !== 'string').map(([k]) => k)).toEqual([]);
      expect(en.filter(([k]) => k.includes('uncounted') && !loc[k]!.includes('{{count}}')).map(([k]) => k)).toEqual([]);
    });
  }
});

// ROUT-1298: the call detail (sections, reasons a figure is missing, call settings phrases) is translated in every locale.
describe('ROUT-1298 call detail translated in every locale', () => {
  const dir = join(__dirname, 'locales');
  const flat = (o: unknown, p = ''): [string, string][] =>
    typeof o === 'string' ? [[p, o]] : Object.entries(o as object).flatMap(([k, v]) => flat(v, p ? `${p}.${k}` : k));
  const read = (f: string) => Object.fromEntries(flat(JSON.parse(readFileSync(join(dir, f), 'utf-8'))));
  const en = Object.entries(read('en.json')).filter(([k]) =>
    k.startsWith('usage.detail.') || k === 'callConfig.trace.none' || k === 'callConfig.reason.client_kept');
  it('en: texts present, sentence case', () => {
    expect(en.length).toBeGreaterThanOrEqual(55);
    expect(en.flatMap(([, v]) => sentenceCaseViolations(v))).toEqual([]);
  });
  it('it: sentence case', () => {
    const it = read('it.json');
    expect(en.flatMap(([k]) => sentenceCaseViolations(it[k]!))).toEqual([]);
  });
  for (const file of readdirSync(dir).filter(f => f.endsWith('.json') && f !== 'en.json')) {
    it(`${file}: every key present, placeholders kept, no sentence left in English`, () => {
      const loc = read(file);
      expect(en.filter(([k]) => typeof loc[k] !== 'string' || !loc[k]!.trim()).map(([k]) => k)).toEqual([]);
      const ph = (s: string) => (s.match(/\{\{[^}]*\}\}/g) ?? []).sort().join('|');
      expect(en.filter(([k, v]) => ph(loc[k]!) !== ph(v)).map(([k]) => k)).toEqual([]);
      // A single word (Model, Provider, Streaming) may be the same in the language; a sentence may not.
      expect(en.filter(([k, v]) => v.trim().split(/\s+/).length > 2 && loc[k] === v).map(([k]) => k)).toEqual([]);
    });
  }
  it('the keys removed with the old Details card, model change card and compactor card are gone from every locale', () => {
    const gone = ['usage.record.sections.details', 'usage.record.sections.cacheSwitch', 'usage.record.sections.compactor', 'usage.summary.askedFor', 'usage.summary.served', 'callConfig.trace.skipped'];
    for (const file of readdirSync(dir).filter(f => f.endsWith('.json'))) {
      const loc = read(file);
      expect(gone.filter(k => k in loc)).toEqual([]);
    }
  });
});

// ROUT-1315: the manual token value field and the experiment token page are translated in every locale.
describe('Token value texts translated in every locale', () => {
  const dir = join(__dirname, 'locales');
  const flat = (o: unknown, p = ''): [string, string][] =>
    typeof o === 'string' ? [[p, o]] : Object.entries(o as object).flatMap(([k, v]) => flat(v, p ? `${p}.${k}` : k));
  const read = (f: string) => Object.fromEntries(flat(JSON.parse(readFileSync(join(dir, f), 'utf-8'))));
  // The sentences of the token rules are the error catalog's (`apiErrors.token_*`, RLY-765).
  const en = Object.entries(read('en.json')).filter(([k]) => k.startsWith('tokenValue.') || k.startsWith('experiments.tokenCreate.')
    || /^apiErrors\.token_(invalid_chars|prefix_required|prefix_reserved|too_short|too_long|weak|taken)$/.test(k));
  const vars = (s: string) => (s.match(/\{\{\w+\}\}/g) ?? []).sort().join();
  it('covers the new keys', () => expect(en.length).toBe(20));
  for (const file of readdirSync(dir).filter(f => f.endsWith('.json') && f !== 'en.json')) {
    it(`${file.replace(/\.json$/, '')}: no text left in English, same placeholders`, () => {
      const loc = read(file);
      expect(en.filter(([k, v]) => loc[k] === v).map(([k]) => k)).toEqual([]);
      expect(en.filter(([k, v]) => typeof loc[k] !== 'string' || vars(loc[k]!) !== vars(v)).map(([k]) => k)).toEqual([]);
    });
  }
});

// RLY-801: the profile error sentences (the catalog's `apiErrors.*` codes of /api/profiles) are translated in every locale.
describe('Profile error texts translated in every locale', () => {
  const dir = join(__dirname, 'locales');
  const flat = (o: unknown, p = ''): [string, string][] =>
    typeof o === 'string' ? [[p, o]] : Object.entries(o as object).flatMap(([k, v]) => flat(v, p ? `${p}.${k}` : k));
  const read = (f: string) => Object.fromEntries(flat(JSON.parse(readFileSync(join(dir, f), 'utf-8'))));
  const inScope = (k: string) => /^apiErrors\.(profile_not_found|profile_in_use|immutable_builtin_profile|invalid_kind|routing_profile_unsupported|privacy_requirements_routing_only|field_not_in_kind)$/.test(k);
  const en = Object.entries(read('en.json')).filter(([k]) => inScope(k));
  const vars = (s: string) => (s.match(/\{\{\w+\}\}/g) ?? []).sort().join();
  it('covers the seven codes', () => expect(en.length).toBe(7));
  for (const file of readdirSync(dir).filter(f => f.endsWith('.json') && f !== 'en.json')) {
    it(`${file.replace(/\.json$/, '')}: no text left in English, same placeholders`, () => {
      const loc = read(file);
      expect(en.filter(([k, v]) => loc[k] === v).map(([k]) => k)).toEqual([]);
      expect(en.filter(([k, v]) => typeof loc[k] !== 'string' || vars(loc[k]!) !== vars(v)).map(([k]) => k)).toEqual([]);
    });
  }
});

// ROUT-1311: the export and import tab, the import preview and the labels of the exported fields are translated in every
// locale. Texts are compared after $t() resolution; a word that is really the same in a language goes in SAME_AS_ENGLISH.
describe('ROUT-1311 configuration transfer texts translated in every locale', () => {
  const dir = join(__dirname, 'locales');
  const flat = (o: unknown, p = ''): [string, string][] =>
    typeof o === 'string' ? [[p, o]] : Object.entries(o as object).flatMap(([k, v]) => flat(v, p ? `${p}.${k}` : k));
  const keys = flat(JSON.parse(readFileSync(join(dir, 'en.json'), 'utf-8'))).map(([k]) => k)
    .filter(k => k.startsWith('settings.transfer.') || k === 'settings.tabs.transfer' || k.startsWith('audit.fields.sub.')
      // The words of the fields with a fixed list of values that the preview shows.
      || /^audit\.values\.(configMode|clientValue|target|rotation|stickyKey)\./.test(k)
      || k.startsWith('routers.rewrite.intensities.') || k === 'common.rankingAlgorithm.options.default.label');
  /** The product term Router, and the Compactor optimizer name where a language keeps it. */
  const PRODUCT_TERMS = ['audit.fields.sub.routerId', 'audit.fields.sub.compactor'];
  /** key -> locales where the text is the same word (loanwords, units, native words). */
  const SAME_AS_ENGLISH: Record<string, string> = {
    'audit.values.stickyKey.client': 'de fr it nl ro', // Client
    'audit.values.stickyKey.end-user': 'fil', // End user
    'audit.fields.sub.action': 'fr', // Action
    'audit.fields.sub.bonus': 'az cs da de fi fil fr id it ms nl no ro sk sv tr', // Bonus
    'audit.fields.sub.circuitBreaker': 'fil', // Circuit breaker
    'audit.fields.sub.intents': 'de mr', // Intents
    'audit.fields.sub.audio': 'az cs de es fil fr id it ms nl pl ro sk', // Audio
    'audit.fields.sub.backend': 'de fil nl', // Engine
    'audit.fields.sub.cost': 'ro', // Cost
    'audit.fields.sub.criteria': 'nl', // Criteria
    'audit.fields.sub.description': 'fr', // Description
    'audit.fields.sub.effort': 'fr', // Effort
    'audit.fields.sub.embedding': 'az cs da de fil id it ms pt-BR', // Embedding
    'audit.fields.sub.endpoint': 'az da fil id it ms pt-BR ta', // Endpoint
    'audit.fields.sub.exceptions': 'fr', // Exceptions
    'audit.fields.sub.guardrails': 'pt pt-BR', // Guardrails
    'audit.fields.sub.id': 'az bg cs da de es fil fr id it ja ko ms nl no pl pt pt-BR ro ru sk sv tr uk vi zh', // ID
    'audit.fields.sub.input': 'da fil id it ms', // Input
    'audit.fields.sub.inputPerMillion': 'da id', // Input $/1M
    'audit.fields.sub.judge': 'fil', // Judge
    'audit.fields.sub.label': 'de', // Name
    'audit.fields.sub.limit': 'cs de fil pl sk tr', // Limit
    'audit.fields.sub.log': 'da ms', // Log
    'audit.fields.sub.metric': 'fil', // Metric
    'audit.fields.sub.messages': 'fr', // Messages
    'audit.fields.sub.mode': 'fr id', // Mode
    'audit.fields.sub.model': 'az cs da id ms nl pl ro sk tr', // Model
    'audit.fields.sub.modelId': 'az cs da id ms nl pl ro sk tr', // Model
    'audit.fields.sub.name': 'de', // Name
    'audit.fields.sub.notifications': 'fr', // Notifications
    'audit.fields.sub.optimizersEnabled': 'de nl', // Optimizers
    'audit.fields.sub.output': 'da fil id it ms', // Output
    'audit.fields.sub.outputPerMillion': 'da id', // Output $/1M
    'audit.fields.sub.period': 'sv', // Period
    'audit.fields.sub.privacy': 'it nl', // Privacy
    'audit.fields.sub.profileId': 'fil', // Profile
    'audit.fields.sub.prompt': 'az cs da de es fil hu id it nl no pl pt pt-BR ro sk sv', // Prompt
    'audit.fields.sub.provider': 'fil it nl', // Provider
    'audit.fields.sub.providerId': 'fil it nl', // Provider
    'audit.fields.sub.quota': 'fil fr it pt', // Quota
    'audit.fields.sub.reference': 'cs da', // Reference
    'audit.fields.sub.region': 'az cs da de no pl sv', // Region
    'audit.fields.sub.role': 'cs fil', // Role
    'audit.fields.sub.rotation': 'da de fil fr sv', // Rotation
    'audit.fields.sub.selector': 'es fil nl ro', // Selector
    'audit.fields.sub.source': 'fr', // Source
    'audit.fields.sub.streaming': 'az bg cs da de es fi fil fr he hu id it ms nl no pl pt pt-BR ro sk sv sw th tr vi', // Streaming
    'audit.fields.sub.target': 'fil id ms', // Target
    'audit.fields.sub.targetPercent': 'fil id', // Target (%)
    'audit.fields.sub.timeout': 'cs da fil it no pt ro sv', // Timeout
    'audit.fields.sub.timeoutMs': 'da de fil it nl pt-BR sv', // Timeout
    'audit.fields.sub.training': 'de nl', // Training
    'audit.fields.sub.type': 'da fr nl no', // Type
    'audit.fields.sub.upstreamModelId': 'cs fil nl sk', // Upstream model
    'audit.fields.sub.vision': 'fr', // Vision
    'settings.transfer.action.conflict': 'nl ro', // Conflict
    'settings.transfer.columns.details': 'de nl', // Details
    'settings.transfer.columns.item': 'az da de nl no pl ro sv', // Element
    'settings.transfer.columns.section': 'fr', // Section
    'settings.transfer.export.passphrase': 'de fil it', // Passphrase
    'settings.transfer.import.title': 'ms pl', // Import
    'settings.transfer.sections.routers': 'nl pt', // Routers
  };
  for (const file of readdirSync(dir).filter(f => f.endsWith('.json') && f !== 'en.json')) {
    const code = file.replace(/\.json$/, '');
    it(`${code}: no configuration transfer text left in English`, () => {
      const t = i18n.getFixedT(code);
      const english = i18n.getFixedT('en');
      const allowed = (k: string) => PRODUCT_TERMS.includes(k) || (SAME_AS_ENGLISH[k]?.split(' ').includes(code) ?? false);
      expect(keys.filter(k => t(k) === english(k) && !allowed(k))).toEqual([]);
    });
  }
});

// RLY-644: the text a guardrail checks, in the rule's select and in the call trace. No exception: every one of these
// is a phrase, so none is the same word in another language.
describe('RLY-644 guardrail scope texts translated in every locale', () => {
  const dir = join(__dirname, 'locales');
  const read = (f: string) => JSON.parse(readFileSync(join(dir, f), 'utf-8')).common;
  const texts = (f: string): Record<string, string> => {
    const c = read(f);
    return {
      ...Object.fromEntries(['Label', 'Hint', 'User', 'New', 'Conversation'].map(k => [`requestScope${k}`, c.securityRules[`requestScope${k}`]])),
      guardrailNoText: c.trace.guardrailNoText,
    };
  };
  const english = texts('en.json');
  for (const file of readdirSync(dir).filter(f => f.endsWith('.json') && f !== 'en.json')) {
    it(`${file}: no guardrail scope text left in English`, () => {
      expect(Object.entries(texts(file)).filter(([k, v]) => !v || v === english[k]).map(([k]) => k)).toEqual([]);
    });
  }
});

// ROUT-1023: the suggested name of a clone is translated in every locale and keeps {{label}}.
describe('clone name suffix translated in every locale', () => {
  const dir = join(__dirname, 'locales');
  const suffix = (f: string) => JSON.parse(readFileSync(join(dir, f), 'utf-8')).profiles.form.copySuffix as string;
  const english = suffix('en.json');
  for (const file of readdirSync(dir).filter(f => f.endsWith('.json') && f !== 'en.json')) {
    it(`${file} translates profiles.form.copySuffix`, () => {
      expect(suffix(file)).toContain('{{label}}');
      expect(suffix(file)).not.toBe(english);
    });
  }
});
