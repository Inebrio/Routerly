import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { mockApi, mockAsk } = vi.hoisted(() => ({ mockApi: vi.fn(), mockAsk: vi.fn() }));
vi.mock('../prompt.js', () => ({ ask: mockAsk }));
vi.mock('../api.js', () => ({
  api: mockApi,
  ApiError: class ApiError extends Error {
    constructor(public status: number, message: string, public code?: string, _retry?: number, public body?: unknown) {
      super(message);
      this.name = 'ApiError';
    }
  },
}));

import { makeExportCommand, makeImportCommand } from './config.js';
import { ApiError } from '../api.js';

const PASS = 'a-long-passphrase-123';
let out: string[];
let err: string[];
let dir: string;
const tty = process.stdin.isTTY;
beforeEach(() => {
  out = []; err = [];
  dir = mkdtempSync(join(tmpdir(), 'routerly-config-'));
  vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.map(String).join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...a) => { err.push(a.map(String).join(' ')); });
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
  delete process.env['ROUTERLY_CONFIG_PASSPHRASE'];
  process.stdin.isTTY = true;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  mockApi.mockReset(); mockAsk.mockReset();
  delete process.env['ROUTERLY_CONFIG_PASSPHRASE'];
  process.stdin.isTTY = tty;
  rmSync(dir, { recursive: true, force: true });
});

const run = async (make: () => ReturnType<typeof makeExportCommand>, ...args: string[]) => {
  const cmd = make();
  cmd.exitOverride();
  await cmd.parseAsync(['node', 'x', ...args]);
};
const exp = (...a: string[]) => run(makeExportCommand, ...a);
const imp = (...a: string[]) => run(makeImportCommand, ...a);
const DOC = { format: 'routerly-config', version: 1, sections: ['models'], models: [] };
const text = () => [...out, ...err].join('\n').replace(/\x1b\[[0-9;]*m/g, '');

describe('routerly export', () => {
  beforeEach(() => { mockApi.mockResolvedValue(DOC); });

  it('without options sends an empty body and prints only the JSON', async () => {
    await exp();
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/config/export', {});
    expect(JSON.parse(out.join('\n'))).toEqual(DOC);
    expect(mockAsk).not.toHaveBeenCalled();
  });

  it('asks the passphrase twice, without echo, on stderr', async () => {
    mockAsk.mockResolvedValue({ passphrase: PASS, again: PASS });
    await exp('--with-tokens', '--with-credentials', '--sections', 'routers, connections');
    const [questions, options] = mockAsk.mock.calls[0]!;
    expect(questions).toEqual([expect.objectContaining({ type: 'password', name: 'passphrase' }), expect.objectContaining({ type: 'password', name: 'again' })]);
    expect(JSON.stringify(questions)).not.toContain('mask');
    expect(options).toEqual({ output: process.stderr });
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/config/export', { sections: ['routers', 'connections'], includeTokens: true, includeCredentials: true, passphrase: PASS });
    expect(text()).not.toContain(PASS);
  });

  it('refuses two different passphrases before calling the service', async () => {
    mockAsk.mockResolvedValue({ passphrase: PASS, again: `${PASS}x` });
    await expect(exp('--with-tokens')).rejects.toThrow('exit 1');
    expect(mockApi).not.toHaveBeenCalled();
    expect(text()).not.toContain(PASS);
  });

  it('takes the passphrase from the environment', async () => {
    process.env['ROUTERLY_CONFIG_PASSPHRASE'] = PASS;
    process.stdin.isTTY = false;
    await exp('--with-tokens');
    expect(mockAsk).not.toHaveBeenCalled();
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/config/export', { includeTokens: true, passphrase: PASS });
    expect(text()).not.toContain(PASS);
  });

  it('without a terminal and without the variable names the variable', async () => {
    process.stdin.isTTY = false;
    await expect(exp('--with-credentials')).rejects.toThrow('exit 1');
    expect(text()).toContain('ROUTERLY_CONFIG_PASSPHRASE');
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('-o replaces an existing file with one only the owner can read', async () => {
    const file = join(dir, 'c.json');
    writeFileSync(file, 'old');
    chmodSync(file, 0o644);
    await exp('-o', file);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(DOC);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(['c.json']);
    expect(out).toEqual([]);
  });

  it('-o on a named pipe writes into it and leaves it a pipe', async () => {
    const pipe = join(dir, 'p');
    execFileSync('mkfifo', [pipe]);
    const reader = spawn('cat', [pipe]);
    let read = '';
    reader.stdout.on('data', chunk => { read += chunk; });
    const closed = new Promise(resolve => reader.on('close', resolve));
    await exp('-o', pipe);
    expect(lstatSync(pipe).isFIFO()).toBe(true);
    await closed;
    expect(JSON.parse(read)).toEqual(DOC);
    expect(readdirSync(dir)).toEqual(['p']);
  });

  it('-o on a link to a device keeps the link', async () => {
    const link = join(dir, 'null');
    symlinkSync('/dev/null', link);
    await exp('-o', link);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readdirSync(dir)).toEqual(['null']);
  });

  it.each([['an existing', true], ['a missing', false]])('-o on a link to %s file writes the file and keeps the link', async (_name, exists) => {
    const file = join(dir, 'c.json');
    const link = join(dir, 'link');
    if (exists) { writeFileSync(file, 'old'); chmodSync(file, 0o644); }
    symlinkSync(file, link);
    await exp('-o', link);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(DOC);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir).sort()).toEqual(['c.json', 'link']);
  });

  it('-o in a missing folder exits 1', async () => {
    await expect(exp('-o', join(dir, 'no', 'c.json'))).rejects.toThrow('exit 1');
  });

  it('shows the message of the service and writes no file', async () => {
    mockApi.mockRejectedValue(new ApiError(403, 'Required permission: config:export'));
    await expect(exp('-o', join(dir, 'c.json'))).rejects.toThrow('exit 1');
    expect(text()).toContain('Required permission: config:export');
    expect(readdirSync(dir)).toEqual([]);
  });
});

const PLAN = {
  items: [
    { section: 'models', id: 'oa/gpt', action: 'create' },
    { section: 'routers', id: 'main', name: 'main', action: 'update', changes: [{ field: 'models', redacted: true }], tokens: { add: 1, skipped: [{ id: 't9', code: 'token_in_use' }] } },
    { section: 'routers', id: 'x', name: 'x', action: 'conflict', code: 'reference_missing', detail: [{ path: 'models[0]', message: 'model not found' }] },
    { section: 'connections', id: 'c', name: 'C', action: 'unchanged', notes: [{ note: 'not_importable', fields: ['foo'] }] },
  ],
  counts: { create: 1, update: 1, unchanged: 1, conflict: 1 },
  baseRevision: 'rev1',
  secrets: 'none',
};
const RESULT = {
  outcome: 'success', applied: [{ section: 'models', id: 'oa/gpt', steps: ['POST'], notClearable: ['extra'], updated: true }],
  skipped: [{ section: 'routers', id: 'main', reason: 'update_needs_replace' }], tokensSkipped: [{ section: 'routers', owner: 'main', id: 't9', code: 'token_in_use' }],
  rolledBack: [], notRolledBack: [], backups: ['/h/config/routers.json.bak'], counts: { applied: 1, skipped: 1, unchanged: 1, failed: 0, rolledBack: 0, notRolledBack: 0 },
};
const file = (doc: unknown = DOC) => {
  const p = join(dir, 'in.json');
  writeFileSync(p, typeof doc === 'string' ? doc : JSON.stringify(doc));
  return p;
};
const serve = (plan: unknown = PLAN, result: unknown = RESULT) => mockApi.mockImplementation(async (_m, path: string) => (path.endsWith('/preview') ? plan : result));
const importCalls = () => mockApi.mock.calls.filter((c) => c[1] === '/api/config/import');

describe('routerly import', () => {
  it('--dry-run prints the preview and sends no import', async () => {
    serve();
    await imp(file(), '--dry-run');
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/config/import/preview', { document: DOC });
    expect(importCalls()).toHaveLength(0);
    for (const s of ['models', 'routers', 'create', 'skip (use --on-conflict replace)', 'reference_missing', 'model not found', 'not_importable: foo', '1 token to add', 't9']) expect(text()).toContain(s);
  });

  it('--yes applies with the baseRevision of the preview', async () => {
    serve();
    await imp(file(), '--yes', '--on-conflict', 'replace');
    expect(importCalls()[0]![2]).toEqual({ document: DOC, baseRevision: 'rev1', onConflict: 'replace' });
    expect(mockAsk).not.toHaveBeenCalled();
    for (const s of ['oa/gpt', 'update_needs_replace', 'extra', 'routers.json.bak']) expect(text()).toContain(s);
  });

  it('asks before writing; no means nothing written', async () => {
    serve();
    mockAsk.mockResolvedValue({ ok: false });
    await imp(file());
    expect(mockAsk.mock.calls[0]![0]).toEqual([expect.objectContaining({ type: 'confirm', default: false })]);
    expect(importCalls()).toHaveLength(0);
  });

  it('without a terminal asks for --yes', async () => {
    serve();
    process.stdin.isTTY = false;
    await expect(imp(file())).rejects.toThrow('exit 1');
    expect(text()).toContain('--yes');
    expect(importCalls()).toHaveLength(0);
  });

  it('with nothing to write says so and sends no import', async () => {
    serve({ ...PLAN, items: [], counts: { create: 0, update: 1, unchanged: 0, conflict: 0 } });
    await imp(file(), '--yes');
    expect(text()).toContain('Nothing to import');
    expect(importCalls()).toHaveLength(0);
  });

  it.each(['{', undefined])('exits 1 without calling the service on a bad file (%s)', async (content) => {
    await expect(imp(content === undefined ? join(dir, 'missing.json') : file(content))).rejects.toThrow('exit 1');
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('asks the passphrase of a file with secrets and sends it only in the body', async () => {
    serve();
    mockAsk.mockResolvedValue({ passphrase: PASS });
    const doc = { ...DOC, secrets: { data: 'x' } };
    await imp(file(doc), '--yes');
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/config/import/preview', { document: doc, passphrase: PASS });
    expect(importCalls()[0]![2]).toMatchObject({ passphrase: PASS });
    expect(text()).not.toContain(PASS);
  });

  it('--ignore-secrets asks nothing and says so to the service', async () => {
    serve();
    const doc = { ...DOC, secrets: { data: 'x' } };
    await imp(file(doc), '--dry-run', '--ignore-secrets');
    expect(mockAsk).not.toHaveBeenCalled();
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/config/import/preview', { document: doc, ignoreSecrets: true });
  });

  it.each([[403, 'Required permission: config:import'], [409, 'The configuration changed after the preview'], [422, 'The passphrase is wrong']])('shows the %i of the service and exits 1', async (status, message) => {
    mockApi.mockRejectedValue(new ApiError(status as number, message as string));
    await expect(imp(file(), '--yes')).rejects.toThrow('exit 1');
    expect(text()).toContain(message);
  });

  it('a failed import prints the outcome, the failed step and what was left', async () => {
    const body = { ...RESULT, outcome: 'partial', failed: { section: 'routers', id: 'main', step: 'PUT', status: 500, error: { message: 'boom' } }, notRolledBack: [{ section: 'models', id: 'oa/gpt', reason: 'delete_failed' }] };
    mockApi.mockImplementation(async (_m, path: string) => {
      if (path.endsWith('/preview')) return PLAN;
      throw new ApiError(422, 'A step of the import failed', 'config_import_failed', undefined, body);
    });
    await expect(imp(file(), '--yes')).rejects.toThrow('exit 1');
    for (const s of ['A step of the import failed', 'partial', 'PUT', 'boom', 'delete_failed']) expect(text()).toContain(s);
  });

  it('rejects an unknown --on-conflict', async () => {
    await expect(imp(file(), '--on-conflict', 'merge')).rejects.toThrow();
    expect(mockApi).not.toHaveBeenCalled();
  });
});
