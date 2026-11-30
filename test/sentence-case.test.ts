// ROUT-921 (parte 4 di ROUT-891): names, headings and CLI output are sentence case everywhere the product speaks,
// and the same names are used in the CLI, the docs and the dashboard. The checker is shared with the dashboard
// (packages/dashboard/src/sentence-case.ts). Sources of names: en.json, and the label fields of the shared catalogs.
import { describe, it, expect } from 'vitest';
import ts from 'typescript';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, extname } from 'node:path';
import { sentenceCaseViolations } from '../packages/dashboard/src/sentence-case';
import { OPTIMIZER_CATALOG } from '../packages/shared/src/types/optimizers';
import { ROTATION_CATALOG, STICKY_KEY_CATALOG } from '../packages/shared/src/types/experiments';
import { COMPACTOR_CATALOG } from '../packages/shared/src/types/compactor';
import { REQUEST_TYPES, requestTypeLabel } from '../packages/shared/src/types/usage';

const ROOT = join(__dirname, '..');
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The text the checker reads: a literal \n is a line break, and ' - ' or two spaces separate segments. */
export function toSegments(text: string): string {
  return text.replace(/\\n/g, '\n').replace(/ - | {2,}/g, '\n');
}

/** Names of two or more words, from the sources of labels. */
function collectLabels(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) node.forEach(v => collectLabels(v, out));
  else if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (k === 'label' && typeof v === 'string') out.push(v);
      else collectLabels(v, out);
    }
  }
  return out;
}

function flatten(o: Record<string, unknown>, out: string[] = []): string[] {
  for (const v of Object.values(o)) {
    if (v && typeof v === 'object') flatten(v as Record<string, unknown>, out);
    else if (typeof v === 'string') out.push(v);
  }
  return out;
}

export function collectNames(): string[] {
  const en = JSON.parse(readFileSync(join(ROOT, 'packages/dashboard/src/locales/en.json'), 'utf-8'));
  const raw = [
    ...flatten(en),
    ...collectLabels(OPTIMIZER_CATALOG),
    ...collectLabels(COMPACTOR_CATALOG),
    ...collectLabels(ROTATION_CATALOG),
    ...collectLabels(STICKY_KEY_CATALOG),
    ...REQUEST_TYPES.map(t => requestTypeLabel(t)),
  ];
  const names = new Set<string>();
  for (const v of raw) {
    const t = v.trim();
    if (t.length > 80 || /\{\{|\$t\(|<[^>]+>|\n/.test(t)) continue;
    if (t.split(/\s+/).length < 2) continue;
    names.add(t);
  }
  return [...names];
}

/** Case-insensitive match of any name as a whole phrase. */
function nameRegex(names: string[]): RegExp {
  const alt = [...names].sort((a, b) => b.length - a.length).map(escapeRe).join('|');
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${alt})(?![\\p{L}\\p{N}])`, 'giu');
}

/** Occurrences of a name written in Title Case (or otherwise not as the name's sentence-case form). */
export function nameViolations(text: string, re: RegExp): string[] {
  const out: string[] = [];
  for (const m of toSegments(text).matchAll(re)) {
    if (sentenceCaseViolations(m[0]).length > 0) out.push(m[0]);
  }
  return out;
}

const names = collectNames();
const re = nameRegex(names);

function walk(dir: string, accept: (file: string) => boolean, skip: RegExp): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (skip.test(relative(ROOT, full))) continue;
    if (statSync(full).isDirectory()) out.push(...walk(full, accept, skip));
    else if (accept(full)) out.push(full);
  }
  return out;
}

// docs/analysis, docs/analisi and docs/uat are not published (website/docusaurus.config.ts excludes them).
const SKIP = /(^|\/)(node_modules|build|\.docusaurus|versioned_docs|versioned_sidebars|dist|coverage)(\/|$)|^docs\/(analysis|analisi|uat)\//;
const docFiles = [
  ...walk(join(ROOT, 'docs'), f => ['.md', '.mdx'].includes(extname(f)), SKIP),
  join(ROOT, 'README.md'),
  ...walk(join(ROOT, 'website/src'), f => ['.md', '.mdx', '.ts', '.tsx', '.js', '.jsx'].includes(extname(f)), SKIP),
];
const cliFiles = walk(join(ROOT, 'packages/cli/src'), f => extname(f) === '.ts', SKIP);

/** The string literals of a TypeScript file (a template is its static parts, joined by a space). */
export function stringLiterals(file: string, text: string): string[] {
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.push(node.text);
    else if (ts.isTemplateExpression(node)) out.push([node.head.text, ...node.templateSpans.map(sp => sp.literal.text)].join(' '));
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
  return out;
}

/** Exemptions for the CLI literals: third-party menus, syntax placeholders and examples, quoted as they appear. */
const CLI_EXEMPT: Array<[string, string]> = [
  ['packages/cli/src/clients/continue.ts', 'Base URL / API Key / Model ID'],
  ['packages/cli/src/commands/mcp-server.ts', 'Name=value'],
  ['packages/cli/src/commands/role.ts', 'Read Only'], // example role name typed by the operator
];

/** Commands name what the operator types (the "My App" of an example): only the command is skipped, not its line. */
export function withoutCommands(text: string): string {
  return text.replace(/`routerly\s[^`\n]*`/g, '``').replace(/^\s*(?:\$ )?(?:.*[|;&] *)?routerly\s.*$/gm, '');
}

/** Headings of docs: a heading line is a sentence, so its words are checked as one. */
function headingViolations(text: string): string[] {
  let fence = false;
  return text.split('\n')
    .filter(l => {
      if (/^\s*(```|~~~)/.test(l)) fence = !fence;
      return !fence && /^#{1,6}\s/.test(l);
    })
    .flatMap(l => sentenceCaseViolations(toSegments(l.replace(/^#{1,6}\s+/, ''))).map(w => `${l.trim()} -> ${w}`));
}

describe('ROUT-921 checker unit cases', () => {
  it('fails Title Case in CLI headers and passes sentence case, brands and symbols', () => {
    for (const bad of ['Error Rate', 'Total Cost', '\\nUsage Report', 'Last Fault', 'Text Completion', 'P95 Latency']) {
      expect(sentenceCaseViolations(toSegments(bad)), bad).not.toEqual([]);
    }
    for (const good of ['Error rate', 'Claude Code', 'regex - Block', 'Total cost', 'Routerly status', 'Model Context Protocol']) {
      expect(sentenceCaseViolations(toSegments(good)), good).toEqual([]);
    }
  });
  it('a name written in Title Case fails in docs, a sentence-case name passes', () => {
    const docRe = nameRegex(['Text completion']);
    expect(nameViolations('Use `Text Completion` here', docRe)).not.toEqual([]);
    expect(nameViolations('Use `Text completion` here', docRe)).toEqual([]);
    const ccrRe = nameRegex(['Conversation context reduction']);
    expect(nameViolations('ccr (Conversation Context Reduction)', ccrRe)).not.toEqual([]);
  });
  it('skips a command, not the prose on the same line', () => {
    const docRe = nameRegex(['PII policies']);
    expect(nameViolations(withoutCommands('**PII Policies** or `routerly router pii`'), docRe)).not.toEqual([]);
    expect(nameViolations(withoutCommands('$ routerly router add --name "PII Policies"'), docRe)).toEqual([]);
  });
  it('the heading checker fails a Title Case heading and passes sentence case', () => {
    expect(headingViolations('## The 8 Optimizers')).not.toEqual([]);
    expect(headingViolations('## The 8 optimizers')).toEqual([]);
  });
});

describe('ROUT-921 names come from every source of labels', () => {
  it('the list holds the en.json texts and the catalog labels, sentence case', () => {
    expect(names).toEqual(expect.arrayContaining(['Text completion', 'Conversation context reduction', 'Model preference policy']));
    expect(names.length).toBeGreaterThan(100);
  });
});

describe('ROUT-921 docs, README and website use the names in sentence case', () => {
  for (const file of docFiles) {
    it(relative(ROOT, file), () => {
      const text = readFileSync(file, 'utf-8');
      expect(nameViolations(withoutCommands(text), re)).toEqual([]);
      expect(headingViolations(text)).toEqual([]);
    });
  }
});

describe('ROUT-921 CLI output strings are sentence case', () => {
  for (const file of cliFiles.filter(f => !/\.test\.ts$/.test(f))) {
    const rel = relative(ROOT, file);
    it(rel, () => {
      const text = readFileSync(file, 'utf-8');
      // Command examples (a help line that starts with the command or a comment) name what the operator types: not checked.
      const prose = (v: string) => v.split('\n').filter(l => !/^\s*(routerly\b|#|\$ )/.test(l)).join('\n');
      const literals = stringLiterals(rel, text).map(prose).filter(v => /\p{L}/u.test(v) && v.trim().split(/\s+/).length >= 2);
      const found = literals
        .filter(v => !CLI_EXEMPT.some(([f, t]) => rel.endsWith(f) && v.includes(t)))
        .flatMap(v => sentenceCaseViolations(toSegments(v)).map(w => `${v} -> ${w}`));
      expect(found).toEqual([]);
      expect(nameViolations(text, re).filter(v => !CLI_EXEMPT.some(([f, t]) => rel.endsWith(f) && t.includes(v)))).toEqual([]);
    });
  }
});
