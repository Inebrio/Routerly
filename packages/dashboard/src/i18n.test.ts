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

// ROUT-918 (ROUT-891): a policy name has one i18n key, and names are sentence case: only the first word
// of a sentence is capitalised; proper names, brands and acronyms are exempt (allowlist below).
const SENTENCE_CASE_ALLOWED = ['Routerly', 'Claude Code', 'Claude Desktop', 'Claude', 'Codex', 'Cursor', 'Cline', 'Continue', 'Zed', 'Anthropic', 'Ollama', 'Gemini', 'Mistral', 'Google', 'Gmail', 'Azure', 'Amazon', 'Microsoft Teams', 'Slack', 'Discord', 'Twilio', 'Grafana Cloud', 'Prometheus', 'Datadog', 'MCP gateway'];
/** Title Case: a word after the first of a segment, or a part after a hyphen, that starts with a capital followed by lowercase and has no other capital. */
export function sentenceCaseViolations(value: string): string[] {
  let s = value.replace(/\{\{[^}]*\}\}/g, ' ').replace(/\$t\([^)]*\)/g, ' ').replace(/<[^>]+>/g, ' ').replace(/`[^`]*`/g, ' ');
  for (const phrase of SENTENCE_CASE_ALLOWED) s = s.split(phrase).join(' ');
  const bad: string[] = [];
  for (const segment of s.split(/[.!?:;()|/→—–«»"“”\n]/)) {
    segment.trim().split(/\s+/).filter(Boolean).forEach((word, i) => {
      // the first word of a segment may start with a capital; a part after a hyphen never may
      word.split('-').slice(i === 0 ? 1 : 0).forEach(part => {
        if (/^[A-Z][a-z]/.test(part) && !/[A-Z]/.test(part.slice(1))) bad.push(word);
      });
    });
  }
  return bad;
}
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
