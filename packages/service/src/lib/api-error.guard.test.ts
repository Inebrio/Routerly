import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Converted error answers stay converted: their bodies come from `apiError`/`forbidden`, never from a
 * hand-written `error:`. Every module file that declares a route of `ROUTES` is checked without being named
 * here; `api.ts`, which also holds the areas still to convert, is checked block by block.
 */
const src = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (file: string) => readFileSync(join(src, file), 'utf8');

/** Converted route prefixes, matched on a whole path segment. Each item that converts an area adds its own. */
const ROUTES = ['/api/auth', '/api/setup', '/api/me', '/api/users', '/api/roles', '/api/sso', '/api/experiments', '/api/spend-groups', '/api/spend-limits', '/api/profiles'];
/** Prefixes whose routes are all in their own files, none in api.ts. */
const OWN_FILES = ['/api/sso', '/api/experiments', '/api/spend-groups', '/api/spend-limits', '/api/profiles'];
/** Named blocks of api.ts, each with the line that opens it. */
const BLOCKS = [
  'function requireCovers(', 'function requirePerm(', 'async function updateUser(',
  'fastify.setErrorHandler(', 'const guardBlocked', 'const authenticate',
];
/** Files without such a route that only answer converted errors, with the bodies they may still write by hand. */
const FILES: Record<string, string[]> = {
  'modules/api/router-scope.ts': [],
  // `takeRevision`: the schema refusal of a malformed body.
  'modules/api/revision.ts': ["error: 'validation_failed'"],
  // Errors of the experiment, spend group and token value routes, written by their helpers.
  'modules/api/experiment-clone.ts': [],
  'modules/api/token-user.ts': [],
  'modules/tokens/router-token.ts': [],
};
/** Files that name a converted route but own other errors: the configuration import, still to convert (RLY-707). */
const OTHERS: Record<string, string[]> = {
  'modules/api/config-import.ts': ["error: 'id_taken'", "error: 'token_in_use'"],
  'modules/config-transfer/apply.ts': ["error: 'internal_error'"],
  // The undo's refusal of a change it cannot put back (ROUT-1205): its own code, not a route's.
  'modules/audit/revert.ts': ["error: 'config_change_not_revertible'"],
};
/** Folders whose every file is converted. */
const FOLDERS = ['modules/sso'];

/**
 * `plainError` (no `params`, so only in English) is for `validation_failed`, which names what is wrong with the
 * request, and for the calls listed here, each with why nobody reads it translated.
 */
const PLAIN: Record<string, string[]> = {
  // `abortTokenCaller`, two sentences (open MCP gateways, `/metrics`): only a caller with an API token gets it,
  // and the dashboard signs in with a session.
  'modules/tokens/routes.ts': ["plainError('token_forbidden_for_api_token', message)"],
  // `device/token` is polled by the CLI alone, which stays in English; the browser gets the translated redirect.
  'modules/sso/routes.ts': ["plainError('sso_device_denied', d.refusal!.message)"],
};

/** The `plainError` calls of a source that are neither `validation_failed` nor listed for the file. */
const unlisted = (file: string, code: string) =>
  [...code.matchAll(/\bplainError\([^\n]*/g)].map(m => m[0])
    .filter(call => !call.startsWith("plainError('validation_failed',") && !(PLAIN[file] ?? []).some(a => call.startsWith(a)));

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

const API = 'modules/api/api.ts';
const mentionsRoute = new RegExp(`['"\`](${ROUTES.join('|')})(/|['"\`?])`);
const converted = modules().filter(f => f !== API && (FOLDERS.some(d => f.startsWith(`${d}/`)) || mentionsRoute.test(read(f))));

describe('converted error answers', () => {
  const api = read(API);
  const apiBlocks = [
    ...ROUTES.flatMap(prefix => blocks(api, routeOpens(prefix))),
    ...BLOCKS.flatMap(name => blocks(api, line => line.trimStart().startsWith(name))),
  ];

  it('finds the files of the converted routes by itself', () => {
    expect(converted).toEqual(expect.arrayContaining(['modules/api/mcp.ts', 'modules/tokens/routes.ts', 'modules/sso/routes.ts', 'modules/sso/services/ldap.ts']));
  });

  it.each(ROUTES.filter(r => !OWN_FILES.includes(r)))('routes under %s write no error body by hand', (prefix) => {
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

  it.each(converted)('%s writes no error body by hand', (file) => {
    const allowed = OTHERS[file] ?? [];
    expect(handWritten(read(file)).filter(f => !allowed.some(a => f.startsWith(a)))).toEqual([]);
    expect(unlisted(file, read(file))).toEqual([]);
  });

  it('the converted blocks of api.ts call `plainError` for `validation_failed` only', () => {
    expect(apiBlocks.flatMap(b => unlisted(API, b))).toEqual([]);
  });

  it('would catch a sentence put back, written by hand or through `plainError`', () => {
    for (const file of ['modules/sso/routes.ts', 'modules/tokens/routes.ts', 'modules/api/mcp.ts']) {
      const source = read(file);
      expect(handWritten(`${source}\nreply.send({ error: 'Free sentence' })`)).not.toEqual([]);
      expect(unlisted(file, `${source}\nplainError('sso_failed', 'x')`)).toEqual(["plainError('sso_failed', 'x')"]);
      expect(unlisted(file, `${source}\nplainError('sso_failed', err.message)`)).toHaveLength(1);
    }
    const back = read('modules/api/mcp.ts').replace("apiError('token_expired')", "{ error: 'token_expired', message: 'This MCP token has expired' }");
    expect(handWritten(back)).not.toEqual([]);
  });

  it('would catch a sentence put back into the profile routes', () => {
    expect(converted).toEqual(expect.arrayContaining(['modules/api/profiles.ts', 'modules/mcp/tools/write.ts', 'modules/audit/revert.ts']));
    const broken = read('modules/api/profiles.ts').replace("apiError('profile_not_found')", "{ error: 'Not found' }");
    expect(handWritten(broken)).not.toEqual([]);
  });

  it('would catch a sentence put back into the experiment routes', () => {
    const file = 'modules/api/experiments.ts';
    expect(converted).toEqual(expect.arrayContaining([file, 'modules/api/spend-groups.ts', 'modules/api/spend-limits.ts']));
    const broken = read(file).replace("apiError('experiment_not_found')", "{ error: 'Not found' }");
    expect(handWritten(broken)).not.toEqual([]);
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
