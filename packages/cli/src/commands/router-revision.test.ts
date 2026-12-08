import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

// ROUT-1229: every CLI write of a router it has read sends the revision read and stops on a 409 revision_conflict.

const { mockApi } = vi.hoisted(() => ({ mockApi: vi.fn() }));

vi.mock('../api.js', () => ({
  api: mockApi,
  ApiError: class ApiError extends Error {
    constructor(public status: number, message: string, public code?: string) {
      super(message);
      this.name = 'ApiError';
    }
  },
}));

// pii add is a wizard: every prompt gets an answer that is valid for it.
vi.mock('inquirer', () => ({
  default: { prompt: vi.fn().mockResolvedValue({ target: 'both', entities: 'EMAIL', customPatterns: '', outputBufferSize: '50' }) },
}));

vi.mock('../store.js', () => ({
  getCurrentAccount: vi.fn().mockResolvedValue({ alias: 't', serverUrl: 'http://localhost:3000', email: 'a@b.c', token: 'jwt', expiresAt: Date.now() + 3_600_000 }),
}));

import { makeRouterCommand } from './router.js';
import { makeProfilesCommand } from './profiles.js';
import { makeOptimizersCommand } from './optimizers.js';
import { ApiError } from '../api.js';

const router = {
  id: 'r1', name: 'my-api', revision: 'rev-router', timeoutMs: 5000, autoRouting: true,
  models: [{ modelId: 'openai/gpt-4' }, { modelId: 'openai/gpt-3.5' }],
  policies: [{ type: 'health', enabled: true }, { type: 'cheapest', enabled: true }],
  tokens: [{ id: 'tok-1', tokenSnippet: 'sk-rt', createdAt: '2026-01-01T00:00:00Z', revision: 'rev-token' }],
  members: [{ userId: 'u1', role: 'viewer', revision: 'rev-member' }],
  guardrails: { rules: [{ type: 'regex', target: 'request', config: { patterns: ['x'] }, block: true }] }, pii: { policies: [{ type: 'email', action: 'mask' }] },
  compactor: { enabled: false, mode: 'auto', policies: [] },
  exceptions: [{ id: 'exc_aa', match: 'gpt-4o', targetModelId: 'openai/gpt-4' }, { id: 'exc_bb', match: 'claude-*', targetModelId: 'openai/gpt-3.5' }],
};
const passthrough = { ...router, id: 'p1', name: 'my-pass', kind: 'passthrough', models: [{ modelId: '__passthrough__' }, ...router.models] };

let out: string[];
let err: string[];

beforeEach(() => {
  out = []; err = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...a) => { err.push(a.join(' ')); });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
  mockApi.mockImplementation(async (method: string, path: string, body?: { exceptions?: unknown }) => {
    if (method === 'GET' && path === '/api/routers') return [router, passthrough];
    if (method === 'GET' && path === '/api/users') return [{ id: 'u1', email: 'alice@example.com' }];
    if (method === 'GET') return [];
    return { ...router, exceptions: body?.exceptions ?? router.exceptions };
  });
});
afterEach(() => { vi.restoreAllMocks(); mockApi.mockReset(); });

const run = (make: () => any, ...args: string[]) => { const c = make(); c.exitOverride(); return c.parseAsync(['node', 'routerly', ...args]); };
const writes = () => mockApi.mock.calls.filter(c => (c[0] === 'PUT' || c[0] === 'PATCH') && String(c[1]).startsWith('/api/routers'));

type Case = [family: string, make: () => any, args: string[], path: string, revision: string];
const R = makeRouterCommand;
const cases: Case[] = [
  ['router edit', R, ['edit', 'my-api', '--timeout', '9000'], '/api/routers/r1', 'rev-router'],
  ['routing update', R, ['routing', 'update', 'my-api', '--auto-routing'], '/api/routers/r1', 'rev-router'],
  ['routing policy enable', R, ['routing', 'policy', 'enable', 'my-api', 'health'], '/api/routers/r1', 'rev-router'],
  ['routing policy disable', R, ['routing', 'policy', 'disable', 'my-api', 'health'], '/api/routers/r1', 'rev-router'],
  ['routing policy reorder', R, ['routing', 'policy', 'reorder', 'my-api', 'cheapest,health'], '/api/routers/r1', 'rev-router'],
  ['model add', R, ['model', 'add', 'my-api', 'openai/gpt-5'], '/api/routers/r1', 'rev-router'],
  ['model remove', R, ['model', 'remove', 'my-api', 'openai/gpt-4'], '/api/routers/r1', 'rev-router'],
  ['model set-prompt', R, ['model', 'set-prompt', 'my-api', 'openai/gpt-4', '--prompt', 'complex'], '/api/routers/r1', 'rev-router'],
  ['model reorder', R, ['model', 'reorder', 'my-api', 'openai/gpt-3.5,openai/gpt-4'], '/api/routers/r1', 'rev-router'],
  ['exception add', R, ['passthrough', 'exception', 'add', 'my-pass', '--match', 'o3', '--target', 'openai/gpt-4'], '/api/routers/p1', 'rev-router'],
  ['exception remove', R, ['passthrough', 'exception', 'remove', 'my-pass', 'exc_aa'], '/api/routers/p1', 'rev-router'],
  ['exception move', R, ['passthrough', 'exception', 'move', 'my-pass', 'exc_bb', '--to', '1'], '/api/routers/p1', 'rev-router'],
  ['token edit', R, ['token', 'edit', 'my-api', 'tok-1', '--labels', 'dev'], '/api/routers/r1/tokens/tok-1', 'rev-token'],
  ['member set-role', R, ['member', 'set-role', 'my-api', '--email', 'alice@example.com', '--role', 'admin'], '/api/routers/r1/members/u1', 'rev-member'],
  ['call-config set', R, ['call-config', 'set', 'my-api', '--disable'], '/api/routers/r1', 'rev-router'],
  ['call-config clear', R, ['call-config', 'clear', 'my-api'], '/api/routers/r1', 'rev-router'],
  ['privacy set', R, ['privacy', 'set', 'my-api', '--zero-retention'], '/api/routers/r1', 'rev-router'],
  ['privacy clear', R, ['privacy', 'clear', 'my-api'], '/api/routers/r1', 'rev-router'],
  ['compactor set', R, ['compactor', 'set', 'my-api', '--target', '70'], '/api/routers/r1', 'rev-router'],
  ['compactor enable', R, ['compactor', 'enable', 'my-api'], '/api/routers/r1', 'rev-router'],
  ['compactor clear', R, ['compactor', 'clear', 'my-api'], '/api/routers/r1', 'rev-router'],
  ['rewrite set', R, ['rewrite', 'set', 'my-api', '--disable'], '/api/routers/r1', 'rev-router'],
  ['rewrite clear', R, ['rewrite', 'clear', 'my-api'], '/api/routers/r1', 'rev-router'],
  ['guardrails', R, ['guardrails', 'my-api', '--remove-rule', '0'], '/api/routers/r1/guardrails', 'rev-router'],
  ['pii add', R, ['pii', 'add', 'my-api'], '/api/routers/r1/guardrails', 'rev-router'],
  ['pii remove', R, ['pii', 'remove', 'my-api', '0'], '/api/routers/r1/guardrails', 'rev-router'],
  ['profiles set', makeProfilesCommand, ['set', 'my-api', 'optimizer', '--none'], '/api/routers/r1/profiles', 'rev-router'],
  ['optimizers config', makeOptimizersCommand, ['config', 'my-api', '--enable', 'ccr'], '/api/routers/r1', 'rev-router'],
];

describe('router writes send the revision read (AC1)', () => {
  it.each(cases)('%s', async (_family, make, args, path, revision) => {
    await run(make, ...args).catch(() => {});
    const w = writes();
    expect(w, `writes; stderr: ${err.join(' | ')}`).toHaveLength(1);
    expect(w[0]![1]).toBe(path);
    expect(w[0]![2]).toMatchObject({ revision });
  });

  it('sends no revision when the server does not give one (older service)', async () => {
    mockApi.mockImplementation(async (method: string) => (method === 'GET' ? [{ ...router, revision: undefined }] : router));
    await run(R, 'edit', 'my-api', '--timeout', '9000');
    expect(writes()[0]![2]).not.toHaveProperty('revision');
  });
});

describe('a stale read stops the command (AC2)', () => {
  const conflict = () => {
    const base = mockApi.getMockImplementation()!;
    mockApi.mockImplementation(async (method: string, path: string, body?: unknown) => {
      if (method === 'PUT' || method === 'PATCH') throw new ApiError(409, 'The resource was changed after it was read; read it again and retry.', 'revision_conflict');
      return base(method, path, body);
    });
  };
  const message = 'Router "my-api" changed after it was read: nothing was saved. Run the command again.';

  it.each(cases.map(c => [c[0], c[1], c[2]] as const))('%s: message, exit 1, one write', async (_family, make, args) => {
    conflict();
    await expect(run(make, ...args)).rejects.toThrow('exit 1');
    expect(writes()).toHaveLength(1);
    const name = args.includes('my-pass') ? 'my-pass' : 'my-api';
    expect(err.join('\n')).toContain(`Error: ${message.replace('my-api', name)}`);
  });

  it.each([
    ['call-config set', ['call-config', 'set', 'my-api', '--disable', '--json']],
    ['privacy clear', ['privacy', 'clear', 'my-api', '--json']],
    ['compactor enable', ['compactor', 'enable', 'my-api', '--json']],
    ['rewrite clear', ['rewrite', 'clear', 'my-api', '--json']],
    ['exception remove', ['passthrough', 'exception', 'remove', 'my-pass', 'exc_aa', '--json']],
  ])('%s --json prints { error, code }', async (_family, args) => {
    conflict();
    await expect(run(R, ...args)).rejects.toThrow('exit 1');
    const parsed = JSON.parse(out.join('\n'));
    expect(parsed.code).toBe('revision_conflict');
    expect(parsed.error).toMatch(/changed after it was read: nothing was saved/);
  });

  it('profiles set and optimizers config --json print { error, code }', async () => {
    conflict();
    await expect(run(makeProfilesCommand, 'set', 'my-api', 'optimizer', '--none', '--json')).rejects.toThrow('exit 1');
    await expect(run(makeOptimizersCommand, 'config', 'my-api', '--enable', 'ccr', '--json')).rejects.toThrow('exit 1');
    const objs = out.join('\n').split(/\n(?=\{)/).map(s => JSON.parse(s));
    expect(objs.map(o => o.code)).toEqual(['revision_conflict', 'revision_conflict']);
  });

  it('other errors pass through unchanged', async () => {
    mockApi.mockImplementation(async (method: string) => {
      if (method === 'GET') return [router];
      throw new ApiError(409, 'A router named "x" already exists.', 'conflict');
    });
    await expect(run(R, 'edit', 'my-api', '--name', 'x')).rejects.toThrow('exit 1');
    expect(err.join('\n')).toContain('already exists');
  });
});

describe('token list and member list --json show the revision', () => {
  it('token list --json', async () => {
    await run(R, 'token', 'list', 'my-api', '--json');
    expect(JSON.parse(out.join('\n'))[0].revision).toBe('rev-token');
  });
  it('member list --json', async () => {
    await run(R, 'member', 'list', 'my-api', '--json');
    expect(JSON.parse(out.join('\n'))[0].revision).toBe('rev-member');
  });
});

// AC3: twin of the service's runtime-writer guards. A PUT/PATCH on /api/routers written outside the helper would skip the revision.
describe('guard: router writes go through routerWrite', () => {
  it('no PUT/PATCH on /api/routers outside lib/router-write.ts', () => {
    const src = join(fileURLToPath(new URL('.', import.meta.url)), '..');
    const files: string[] = [];
    const walk = (d: string) => {
      for (const f of readdirSync(d)) {
        const p = join(d, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith('.ts') && !p.endsWith('.test.ts')) files.push(p);
      }
    };
    walk(src);
    const offenders = files
      .filter(p => !p.endsWith(join('lib', 'router-write.ts')))
      .flatMap(p => readFileSync(p, 'utf8').split('\n').map((l, i) => [relative(src, p), i + 1, l] as const))
      .filter(([, , l]) => /['"](PUT|PATCH)['"]\s*,\s*[`'"]\/api\/routers/.test(l))
      .map(([f, n]) => `${f}:${n}`);
    expect(offenders).toEqual([]);
  });
});
