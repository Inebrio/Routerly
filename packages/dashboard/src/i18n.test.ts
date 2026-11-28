import { describe, it, expect, afterEach } from 'vitest';
import i18n from './i18n';
import { ROUTING_POLICY_TYPES } from '@routerly/shared';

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

// ROUT-864: same model during tool use, and the profile pages (built-in names, per-kind
// sentences, summary) are translated in every locale. A text really identical in a language goes in SAME_AS_ENGLISH.
describe('ROUT-864 texts translated in every locale', () => {
  const dir = join(__dirname, 'locales');
  const flat = (o: unknown, p = ''): [string, string][] =>
    typeof o === 'string' ? [[p, o]] : Object.entries(o as object).flatMap(([k, v]) => flat(v, p ? `${p}.${k}` : k));
  const read = (f: string) => Object.fromEntries(flat(JSON.parse(readFileSync(join(dir, f), 'utf-8'))));
  const inScope = (k: string) =>
    /^routers\.general\.form\.keepModelInToolLoop/.test(k) ||
    /^profiles\.(builtinLabels|builtinDescriptions|list\.newProfile|list\.empty|list\.summary|form\.newProfileTitle)\./.test(k) ||
    k === 'profiles.form.assignHint';
  const en = Object.entries(read('en.json')).filter(([k]) => inScope(k));
  /** locale -> keys whose text is the same word in that language. */
  const SAME_AS_ENGLISH: Record<string, string[]> = Object.fromEntries(
    // "Offline" is the native word in these languages.
    ['cs', 'da', 'de', 'fi', 'hu', 'it', 'nl', 'pl', 'sk', 'sv'].map(c => [c, ['profiles.builtinLabels.offline']]));
  // Filipino keeps these two tech terms in English.
  SAME_AS_ENGLISH.fil = ['profiles.builtinLabels.security-injection', 'profiles.builtinLabels.security-pii'];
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

// ROUT-918 (ROUT-891) and ROUT-919: names and texts are sentence case in English and Italian. Only the first
// word of a sentence (or of a segment after . ! ? : ; ( ) | / → › – · « » quotes or a line break) is capitalised;
// proper names, brands and acronyms are exempt through the allowlist below, matched as whole words.
const SENTENCE_CASE_ALLOWED = [
  'Routerly', 'Claude Code', 'Claude Desktop', 'Claude Pro', 'Claude', 'Codex', 'Cursor', 'Cline', 'Continue', 'Zed',
  'Anthropic', 'Ollama', 'Gemini', 'Mistral', 'Google', 'Gmail', 'Azure', 'Amazon', 'Microsoft Teams', 'Slack', 'Discord',
  'Twilio', 'Grafana Cloud', 'Prometheus', 'Datadog', 'MCP gateway', 'Windows', 'Alpine', 'Docker', 'ChatGPT Plus',
  'Azure OpenAI Studio', 'LM Studio', 'Google Authenticator', 'Authy', 'AWS Simple Email Service',
  'Azure Communication Services', 'Teams Incoming Webhook', 'PagerDuty Events API', 'Streamable HTTP', 'Bearer',
  'Responses API', 'AI Act', 'Anna', 'Press Enter', 'press Enter', 'Premi Invio', 'premi Invio', 'Pro/Max',
  // Key names and product names that keep their capital in every language (ROUT-920).
  'Application Support', 'Enter', 'Teams', 'Studio', 'Streamable', 'Azure Communication', 'Azure AI Studio',
  'English', 'Italian', 'Spanish', 'French', 'German', 'Portuguese', 'Russian', 'Chinese', 'Japanese', 'Korean', 'Arabic',
  'Dutch', 'Polish', 'Turkish', 'Greek', 'Hindi', 'Swedish',
];
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Boundaries are ASCII letters and digits only: Arabic or Hebrew prefixes (وLM Studio) still match the whole name.
const wordRe = (p: string) => new RegExp(`(?<![A-Za-z0-9])${escapeRe(p)}(?![A-Za-z0-9])`, 'gu');
const SENTENCE_CASE_ALLOWED_RE = [...SENTENCE_CASE_ALLOWED].sort((a, b) => b.length - a.length).map(wordRe);
/** Brands that take a language suffix (Routerlyn, Codexin): the brand stays capital, the suffix is free. */
const SENTENCE_CASE_BRAND_PREFIX_RE = /(?<![A-Za-z0-9])(Routerly|Codex|Zed|Docker)\p{L}*/gu;
/** Per-locale names whose capital the grammar requires: id 'Anda' (polite form), hu 'Ön' (polite form), vi 'Viet Nam'. */
export const SENTENCE_CASE_LOCALE_ALLOWED: Record<string, string[]> = {
  id: ['Anda'],
  hu: ['Ön'],
  vi: ['Viet Nam'],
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
  ar: ['Routing'],
  az: ['Yönləndirmə', 'İstifadədə', 'Routing'],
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
/** Title Case words in a value: a word after the first of its segment, or a part after a hyphen, that starts with a
 *  capital followed by a lowercase letter and has no other capital. Acronyms and interior capitals (OpenAI) pass. */
export function sentenceCaseViolations(value: string, localeAllowed: string[] = []): string[] {
  let s = value
    .replace(/<code>[\s\S]*?<\/code>/g, ' ')
    .replace(/\{\{[^}]*\}\}/g, ' ')
    .replace(/\$t\([^)]*\)/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/`[^`]*`/g, ' ');
  for (const re of SENTENCE_CASE_ALLOWED_RE) s = s.replace(re, ' ');
  for (const w of localeAllowed) s = s.replace(wordRe(w), ' ');
  s = s.replace(SENTENCE_CASE_BRAND_PREFIX_RE, ' ');
  const bad: string[] = [];
  // sentence ends of other scripts too: devanagari । ॥, arabic ۔ ؟ ؛, full-width 。！？：；（）
  for (const segment of s.split(/[.!?:;()|/→›—–·«»"“”\n।॥۔؟؛。！？：；（）]/)) {
    let first = true;
    for (const word of segment.split(/\s+/).filter(w => /\p{L}/u.test(w))) {
      word.split('-').forEach((part, j) => {
        const leading = first && j === 0; // the first word of a segment may be capitalised; a later part never
        if (!leading && /^\p{Lu}\p{Ll}/u.test(part) && !/\p{Lu}/u.test(part.slice(1))) bad.push(word);
      });
      first = false;
    }
  }
  return bad;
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
        .flatMap(([key, value]) => sentenceCaseViolations(withoutPageNames(key, value, en[key] ?? '', nav, PAGE_MENTIONS[code] ?? []), SENTENCE_CASE_LOCALE_ALLOWED[code] ?? []).map(word => `${key}: ${value} -> ${word}`));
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
      'usage.page.stats.routerCallsHint': [P + 'llm', P + 'semantic-intent'],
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
