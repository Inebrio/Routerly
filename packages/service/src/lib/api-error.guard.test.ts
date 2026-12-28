import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Converted error answers stay converted: their bodies come from `apiError`/`forbidden`, never from a
 * hand-written `error:`. Each item that converts an area adds it to the lists below.
 */
const src = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (file: string) => readFileSync(join(src, file), 'utf8');

/** Route prefixes of api.ts, matched on a whole path segment. */
const ROUTES = ['/api/auth', '/api/setup', '/api/me', '/api/users', '/api/roles'];
/** Named blocks of api.ts, each with the line that opens it. */
const BLOCKS = [
  'function requireCovers(', 'function requirePerm(', 'async function updateUser(',
  'fastify.setErrorHandler(', 'const guardBlocked', 'const authenticate',
];
/** Whole files, with the bodies they may still write by hand. */
const FILES: Record<string, string[]> = {
  'modules/api/router-scope.ts': [],
  // `takeRevision`: the schema refusal of a malformed body.
  'modules/api/revision.ts': ["error: 'validation_failed'"],
  'modules/tokens/routes.ts': [],
};
/** Folders whose every file is converted. */
const FOLDERS = ['modules/sso'];

/**
 * The only sentences written by hand with `plainError` (no `params`, so only in English), file by file:
 * each says more than the catalog sentence of its code. A sentence passed as a variable is text of another
 * system and is not listed, and `validation_failed` names what is wrong with the request.
 */
const PLAIN: Record<string, string[]> = {
  'modules/tokens/routes.ts': ['An API token needs a permission scope'],
  'modules/sso/routes.ts': [
    'Account not found',
    'Unknown or expired login attempt: start again',
    'The identity provider refused the login',
    'Invalid or expired login ticket',
  ],
  'modules/sso/services/ldap.ts': ['The directory entry has no "${idField}" attribute'],
  'modules/sso/services/oauth2.ts': ['The userinfo answer has no "${p.params[\'idField\']}" field'],
  'modules/sso/services/github.ts': ['No verified email on the GitHub account'],
  'modules/sso/services/microsoft.ts': ['The ID token belongs to another Microsoft Entra tenant', 'The ID token has no oid claim'],
  'modules/sso/services/google.ts': ['The Google Workspace domain "${hd}" is not allowed'],
};

/** The sentences a source writes in a `plainError` call, `validation_failed` apart. */
const plainSentences = (code: string) =>
  [...code.matchAll(/\bplainError\(\s*'(?!validation_failed')\w+',\s*(['"`])((?:\\.|(?!\1).)*)\1/g)].map(m => m[2]!);
const unlisted = (file: string, code: string) => plainSentences(code).filter(s => !(PLAIN[file] ?? []).includes(s));

/** `error:` followed by a literal. A type annotation (`error: 'x';` inside a type) is not matched on its own line. */
const handWritten = (code: string) => code.match(/\berror:\s*['"`][^\n]*/g) ?? [];

/** The text from each line that opens a block to the closing brace at the same indentation. */
function blocks(source: string, opens: (line: string) => boolean): string[] {
  const lines = source.split('\n');
  return lines.flatMap((line, i) => {
    if (!opens(line)) return [];
    const indent = line.length - line.trimStart().length;
    const close = new RegExp(`^ {${indent}}\\}\\)?;?\\s*$`);
    const end = lines.findIndex((l, j) => j > i && close.test(l));
    expect(end, `no end found for: ${line.trim()}`).toBeGreaterThan(i);
    return [lines.slice(i, end + 1).join('\n')];
  });
}

const routeOpens = (prefix: string) => (line: string) =>
  new RegExp(`^  fastify\\.(get|post|put|patch|delete)\\b.*\\('${prefix}(/|')`).test(line) ||
  new RegExp(`^  \\}>\\('${prefix}(/|')`).test(line);

function modules(dir = join(src, 'modules')): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory()
    ? modules(join(dir, e.name))
    : e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') ? [relative(src, join(dir, e.name))] : []);
}

describe('converted error answers', () => {
  const api = read('modules/api/api.ts');

  it.each(ROUTES)('routes under %s write no error body by hand', (prefix) => {
    const found = blocks(api, routeOpens(prefix));
    expect(found.length).toBeGreaterThan(0);
    expect(found.flatMap(handWritten)).toEqual([]);
  });

  it.each(BLOCKS)('%s writes no error body by hand', (name) => {
    const found = blocks(api, line => line.trimStart().startsWith(name));
    expect(found).toHaveLength(1);
    expect(found.flatMap(handWritten)).toEqual([]);
  });

  it.each(Object.entries(FILES))('%s writes no error body by hand', (file, allowed) => {
    // The return type of a function may name the code of the body it gives back.
    const found = handWritten(read(file).replace(/^export function takeRevision.*$/m, ''));
    expect(found.filter(f => !allowed.some(a => f.startsWith(a)))).toEqual([]);
  });

  const inFolders = modules().filter(f => FOLDERS.some(d => f.startsWith(`${d}/`)));

  it.each(inFolders)('%s writes no error body by hand', (file) => {
    expect(handWritten(read(file))).toEqual([]);
  });

  it.each([...inFolders, 'modules/tokens/routes.ts'])('%s writes by hand only the listed sentences', (file) => {
    expect(unlisted(file, read(file))).toEqual([]);
  });

  it('would catch a sentence put back into the sign-in or token routes', () => {
    for (const file of ['modules/sso/routes.ts', 'modules/tokens/routes.ts']) {
      const source = read(file);
      expect(handWritten(`${source}\nreply.send({ error: 'Free sentence' })`)).not.toEqual([]);
      expect(unlisted(file, `${source}\nplainError('sso_failed', 'Free sentence')`)).toEqual(['Free sentence']);
    }
  });

  it('answers every missing permission through `forbidden`', () => {
    const offenders = modules().filter(f => /'Forbidden'|Required permission:/.test(read(f)));
    expect(offenders).toEqual([]);
  });

  it('would catch a sentence put back into a route', () => {
    const broken = api.replace("apiError('invalid_credentials')", "{ error: 'Invalid credentials' }");
    expect(blocks(broken, routeOpens('/api/auth')).flatMap(handWritten)).not.toEqual([]);
  });
});
