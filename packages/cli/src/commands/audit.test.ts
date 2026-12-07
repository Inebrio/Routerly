import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

const { mockApi, mockAsk } = vi.hoisted(() => ({
  mockApi: vi.fn(),
  mockAsk: vi.fn(),
}));

vi.mock('../prompt.js', () => ({ ask: mockAsk }));

vi.mock('../api.js', () => ({
  api: mockApi,
  ApiError: class ApiError extends Error {
    status: number;
    code?: string;
    body?: unknown;
    constructor(status: number, message: string, code?: string, _retry?: number, body?: unknown) {
      super(message);
      this.status = status;
      if (code !== undefined) this.code = code;
      this.body = body;
      this.name = 'ApiError';
    }
  },
}));

vi.mock('../store.js', () => ({
  getCurrentAccount: vi.fn().mockResolvedValue({
    alias: 'test',
    serverUrl: 'http://localhost:3000',
    email: 'admin@example.com',
    token: 'jwt-test',
    expiresAt: Date.now() + 3_600_000,
  }),
}));

import { makeAuditCommand } from './audit.js';
import { ApiError } from '../api.js';

afterEach(() => vi.clearAllMocks());

function captureConsole() {
  const lines: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...args) => {
    lines.push(args.map(String).join(' '));
  });
  return { lines, spy };
}

async function run(...args: string[]): Promise<void> {
  const cmd = makeAuditCommand();
  cmd.exitOverride();
  await cmd.parseAsync(['node', 'audit', ...args]);
}

const sampleEntries = [
  {
    id: 'e1',
    timestamp: '2026-06-01T10:00:00.000Z',
    userId: 'u1',
    email: 'admin@example.com',
    endpoint: '/api/models',
    action: 'model:create',
    result: 'success' as const,
    details: { modelId: 'gpt-4' },
  },
  {
    id: 'e2',
    timestamp: '2026-06-02T10:00:00.000Z',
    userId: 'u2',
    email: 'op@example.com',
    endpoint: '/api/auth/login',
    action: 'auth:login',
    result: 'error' as const,
  },
];

describe('routerly audit list', () => {
  it('renders a table with audit entries', async () => {
    mockApi.mockResolvedValue({ entries: sampleEntries });
    const { lines, spy } = captureConsole();

    await run('list');

    spy.mockRestore();
    const output = lines.join('\n');
    expect(output).toContain('model:create');
    expect(output).toContain('auth:login');
    expect(mockApi).toHaveBeenCalledWith('GET', expect.stringContaining('/api/audit'));
  });

  it('outputs raw JSON with --json flag', async () => {
    mockApi.mockResolvedValue({ entries: sampleEntries });
    const { lines, spy } = captureConsole();

    await run('list', '--json');

    spy.mockRestore();
    const parsed = JSON.parse(lines.join('\n'));
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed[0].action).toBe('model:create');
  });

  it('includes user filter in query string when --user is provided', async () => {
    mockApi.mockResolvedValue([sampleEntries[0]!]);
    const { spy } = captureConsole();

    await run('list', '--user', 'admin@example.com');

    spy.mockRestore();
    expect(mockApi).toHaveBeenCalledWith('GET', expect.stringContaining('userId=admin%40example.com'));
  });

  it('shows empty message when no entries returned', async () => {
    mockApi.mockResolvedValue({ entries: [] });
    const { lines, spy } = captureConsole();

    await run('list');

    spy.mockRestore();
    expect(lines.join('\n')).toContain('No audit entries found');
  });

  it('exits 1 on API error', async () => {
    mockApi.mockRejectedValue(new Error('network failure'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });

    await expect(run('list')).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('network failure'));
  });

  it('passes --action, --from, --to, --limit as query params', async () => {
    mockApi.mockResolvedValue([sampleEntries[0]!]);
    const { spy } = captureConsole();

    await run('list', '--action', 'model:create', '--from', '2026-01-01', '--to', '2026-12-31', '--limit', '10');

    spy.mockRestore();
    const url = mockApi.mock.calls[0]![1] as string;
    expect(url).toContain('action=model%3Acreate');
    expect(url).toContain('from=2026-01-01');
    expect(url).toContain('to=2026-12-31');
    expect(url).toContain('pageSize=10');
  });

  it('falls back to userId when email is empty', async () => {
    const entryNoEmail = { ...sampleEntries[0]!, email: '' };
    mockApi.mockResolvedValue({ entries: [entryNoEmail] });
    const { lines, spy } = captureConsole();

    await run('list');

    spy.mockRestore();
    expect(lines.join('\n')).toContain('u1');
  });

  it('uses unknown result color (chalk.white) for unrecognised result value', async () => {
    const entryUnknown = { ...sampleEntries[0]!, result: 'unknown' as 'success' };
    mockApi.mockResolvedValue({ entries: [entryUnknown] });
    const { lines, spy } = captureConsole();

    await run('list');

    spy.mockRestore();
    // Just verify it doesn't throw and renders the table
    expect(lines.join('\n')).toContain('model:create');
  });

  it('renders the forbidden result with yellow color (no crash)', async () => {
    const entry = { ...sampleEntries[0]!, result: 'forbidden' as const };
    mockApi.mockResolvedValue({ entries: [entry] });
    const { lines, spy } = captureConsole();

    await run('list');

    spy.mockRestore();
    expect(lines.join('\n')).toContain('model:create');
  });
});

// ── ROUT-1230: show and revert ──────────────────────────────────────────────

const entry = {
  id: 'c1', timestamp: '2026-12-07T10:00:00.000Z', userId: 'u1', email: 'admin@example.com',
  endpoint: '/api/routers/r1', action: 'router:update', result: 'success' as const,
  details: { id: 'r1', changes: [
    { field: 'name', before: 'old', after: 'new' },
    { field: 'timeoutMs', after: 5000 },
    { field: 'guardrails', redacted: true },
  ] },
};

function io() {
  const out: string[] = []; const err: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.map(String).join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...a) => { err.push(a.map(String).join(' ')); });
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
  return { out, err, exit };
}

/** Routes the mocked api() by method and path; values that are ApiError are thrown. */
function routes(map: Record<string, unknown>) {
  mockApi.mockImplementation(async (method: string, path: string) => {
    const v = map[`${method} ${path}`];
    if (v instanceof Error) throw v;
    if (v === undefined) throw new Error(`unexpected ${method} ${path}`);
    return v;
  });
}
const posts = () => mockApi.mock.calls.filter(c => c[0] === 'POST');

let tty: boolean | undefined;
beforeEach(() => { tty = process.stdin.isTTY; });
afterEach(() => { Object.defineProperty(process.stdin, 'isTTY', { value: tty, configurable: true }); vi.restoreAllMocks(); });
const setTty = (v: boolean) => Object.defineProperty(process.stdin, 'isTTY', { value: v, configurable: true });

describe('routerly audit list (ROUT-1230)', () => {
  it('shows the entry id and filters changes with --changes', async () => {
    mockApi.mockResolvedValue({ entries: sampleEntries });
    const { out } = io();
    await run('list', '--changes');
    expect(out.join('\n')).toContain('e1');
    expect(out.join('\n')).toContain('ID');
    expect(mockApi).toHaveBeenCalledWith('GET', expect.stringContaining('withChanges=true'));
  });
});

describe('routerly audit show', () => {
  it('prints who, what, the object name and the before/after table', async () => {
    routes({ 'GET /api/audit/c1': entry, 'GET /api/routers/r1': { id: 'r1', name: 'Main' } });
    const { out } = io();
    await run('show', 'c1');
    const text = out.join('\n');
    expect(text).toContain('admin@example.com');
    expect(text).toContain('router:update');
    expect(text).toContain('Main');
    expect(text).toMatch(/name.*old.*new/);
    expect(text).toMatch(/timeoutMs.*not set.*5000/);
    expect(text).toMatch(/guardrails.*value not recorded.*value not recorded/);
    expect(text).not.toContain('Undone by');
    expect(text).not.toContain('Undo requires');
  });

  it('falls back to the id when the router cannot be read, and shows revertOf, revertedBy and revert', async () => {
    routes({
      'GET /api/audit/c1': { ...entry, details: { ...entry.details, revertOf: 'c0' }, revertedBy: ['c2', 'c3'], revert: { requires: ['router:write'] } },
      'GET /api/routers/r1': new ApiError(403, 'Forbidden'),
    });
    const { out } = io();
    await run('show', 'c1');
    const text = out.join('\n');
    expect(text).toMatch(/Object\s+r1/);
    expect(text).toMatch(/Undoes\s+c0/);
    expect(text).toMatch(/Undone by\s+c2/);
    expect(text).toMatch(/Undone by\s+c3/);
    expect(text).toMatch(/Undo requires\s+router:write/);
  });

  it('says why undo is not available when revert.reason is set', async () => {
    routes({ 'GET /api/audit/c1': { ...entry, action: 'settings:update', revert: { reason: 'redacted', message: 'Nothing recorded' } } });
    const { out } = io();
    await run('show', 'c1');
    expect(out.join('\n')).toMatch(/Undo not available\s+Nothing recorded/);
    expect(out.join('\n')).toMatch(/Object\s+Settings/);
  });

  it('--json prints the entry as the API returns it', async () => {
    routes({ 'GET /api/audit/c1': entry });
    const { out } = io();
    await run('show', 'c1', '--json');
    expect(JSON.parse(out.join('\n'))).toEqual(entry);
  });

  it('says when an entry has no changes', async () => {
    routes({ 'GET /api/audit/e2': sampleEntries[1] });
    const { out } = io();
    await run('show', 'e2');
    expect(out.join('\n')).toContain('No configuration changes recorded for this entry.');
  });

  it.each([
    [404, 'Audit entry x not found (or not visible to you).'],
    [403, 'You need the audit:read permission to read audit entries.'],
  ])('%i gives a clear message and exit 1', async (status, msg) => {
    routes({ 'GET /api/audit/x': new ApiError(status, 'nope') });
    const { err, exit } = io();
    await expect(run('show', 'x')).rejects.toThrow('exit');
    expect(exit).toHaveBeenCalledWith(1);
    expect(err.join('\n')).toContain(msg);
  });
});

describe('routerly audit revert', () => {
  const ok = { revertOf: 'c1', changeId: 'c9', reverted: ['name', 'timeoutMs'], skipped: [{ field: 'guardrails', reason: 'redacted' }] };

  it('--yes shows the summary, posts and reports restored and skipped fields', async () => {
    routes({ 'GET /api/audit/c1': entry, 'GET /api/routers/r1': { name: 'Main' }, 'POST /api/audit/c1/revert': ok });
    const { out } = io();
    await run('revert', 'c1', '--yes');
    const text = out.join('\n');
    expect(text).toContain('Undo router:update on Main:');
    expect(text).toContain('name: new -> old');
    expect(text).toContain('timeoutMs: 5000 -> not set');
    expect(text).toContain('Undone c1.');
    expect(text).toContain('Restored: name, timeoutMs');
    expect(text).toContain('Skipped: guardrails (value not recorded)');
    expect(posts()).toEqual([['POST', '/api/audit/c1/revert', {}]]);
  });

  it('without a terminal and without --yes writes nothing and exits 1', async () => {
    setTty(false);
    routes({ 'GET /api/audit/c1': entry, 'GET /api/routers/r1': { name: 'Main' } });
    const { err, exit } = io();
    await expect(run('revert', 'c1')).rejects.toThrow('exit');
    expect(exit).toHaveBeenCalledWith(1);
    expect(err.join('\n')).toContain('Undoing a change needs confirmation: run in a terminal or pass --yes. Nothing was changed.');
    expect(posts()).toEqual([]);
  });

  it('in a terminal, answering no cancels without writing', async () => {
    setTty(true);
    routes({ 'GET /api/audit/c1': entry, 'GET /api/routers/r1': { name: 'Main' } });
    mockAsk.mockResolvedValue({ ok: false });
    const { out } = io();
    await run('revert', 'c1');
    expect(out).toContain('Cancelled.');
    expect(posts()).toEqual([]);
  });

  it('security off: in a terminal explains, asks and retries with the confirmation', async () => {
    setTty(true);
    let n = 0;
    mockApi.mockImplementation(async (m: string, p: string) => {
      if (m === 'GET') return p === '/api/audit/c1' ? entry : { name: 'Main' };
      if (n++ === 0) throw new ApiError(422, 'Turning security off stops 2 rules', 'security_disable_unconfirmed', undefined, {});
      return ok;
    });
    mockAsk.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: true });
    const { out, err } = io();
    await run('revert', 'c1');
    expect(err.join('\n')).toContain('Turning security off stops 2 rules');
    expect(posts()).toEqual([['POST', '/api/audit/c1/revert', {}], ['POST', '/api/audit/c1/revert', { confirmDisableSecurity: true }]]);
    expect(out.join('\n')).toContain('Undone c1.');
  });

  it('security off without a terminal: explains and writes nothing', async () => {
    setTty(false);
    routes({ 'GET /api/audit/c1': entry, 'GET /api/routers/r1': { name: 'Main' }, 'POST /api/audit/c1/revert': new ApiError(422, 'Turning security off stops 2 rules', 'security_disable_unconfirmed', undefined, {}) });
    const { err, exit } = io();
    await expect(run('revert', 'c1', '--yes')).rejects.toThrow('exit');
    expect(exit).toHaveBeenCalledWith(1);
    expect(err.join('\n')).toContain('Pass --confirm-disable-security to confirm. Nothing was changed.');
    expect(posts()).toHaveLength(1);
  });

  it('--confirm-disable-security sends the confirmation', async () => {
    routes({ 'GET /api/audit/c1': entry, 'GET /api/routers/r1': { name: 'Main' }, 'POST /api/audit/c1/revert': ok });
    io();
    await run('revert', 'c1', '--yes', '--confirm-disable-security');
    expect(posts()).toEqual([['POST', '/api/audit/c1/revert', { confirmDisableSecurity: true }]]);
  });

  it('data loss: in a terminal explains, asks and retries with the confirmation (ROUT-1243)', async () => {
    setTty(true);
    let n = 0;
    mockApi.mockImplementation(async (m: string, p: string) => {
      if (m === 'GET') return p === '/api/audit/c1' ? entry : { name: 'Main' };
      if (n++ === 0) throw new ApiError(422, 'This retention is stricter than the current one', 'data_loss_unconfirmed', undefined, {});
      return ok;
    });
    mockAsk.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: true });
    const { out, err } = io();
    await run('revert', 'c1');
    expect(err.join('\n')).toContain('stricter');
    expect(posts()).toEqual([['POST', '/api/audit/c1/revert', {}], ['POST', '/api/audit/c1/revert', { confirmDataLoss: true }]]);
    expect(out.join('\n')).toContain('Undone c1.');
  });

  it('data loss without a terminal: says --confirm-data-loss and writes nothing (ROUT-1243)', async () => {
    setTty(false);
    routes({ 'GET /api/audit/c1': entry, 'GET /api/routers/r1': { name: 'Main' }, 'POST /api/audit/c1/revert': new ApiError(422, 'Stricter retention. Send confirmDataLoss: true to confirm.', 'data_loss_unconfirmed', undefined, {}) });
    const { err, exit } = io();
    await expect(run('revert', 'c1', '--yes')).rejects.toThrow('exit');
    expect(exit).toHaveBeenCalledWith(1);
    expect(err.join('\n')).toContain('Pass --confirm-data-loss to confirm. Nothing was changed.');
    expect(err.join('\n')).toContain('Stricter retention.');
    expect(err.join('\n')).not.toContain('confirmDataLoss');
    expect(posts()).toHaveLength(1);
  });

  it('--confirm-data-loss sends the confirmation, alone or with the security one (ROUT-1243)', async () => {
    routes({ 'GET /api/audit/c1': entry, 'GET /api/routers/r1': { name: 'Main' }, 'POST /api/audit/c1/revert': ok });
    io();
    await run('revert', 'c1', '--yes', '--confirm-data-loss');
    await run('revert', 'c1', '--yes', '--confirm-data-loss', '--confirm-disable-security');
    expect(posts()).toEqual([
      ['POST', '/api/audit/c1/revert', { confirmDataLoss: true }],
      ['POST', '/api/audit/c1/revert', { confirmDisableSecurity: true, confirmDataLoss: true }],
    ]);
  });

  it('409 lists the fields that changed, with expected and current values', async () => {
    const body = { error: 'config_change_conflict', message: 'changed', fields: [{ field: 'name', expected: 'new', current: 'other' }, { field: '*', expected: null, current: null }] };
    routes({ 'GET /api/audit/c1': entry, 'GET /api/routers/r1': { name: 'Main' }, 'POST /api/audit/c1/revert': new ApiError(409, 'changed', 'config_change_conflict', undefined, body) });
    const { err, exit } = io();
    await expect(run('revert', 'c1', '--yes')).rejects.toThrow('exit');
    expect(exit).toHaveBeenCalledWith(1);
    const text = err.join('\n');
    expect(text).toContain('Not undone: the configuration changed after this entry.');
    expect(text).toContain('name: expected new, now other');
    expect(text).toContain('the router or profile no longer exists');
  });

  it.each([
    [new ApiError(422, 'Entries of type x cannot be undone', 'config_change_not_revertible', undefined, {}), 'Not undone: Entries of type x cannot be undone'],
    [new ApiError(403, 'Forbidden: settings:write required', 'forbidden', undefined, {}), 'Not undone: Forbidden: settings:write required'],
    [new ApiError(400, 'Invalid router: name: too long', 'validation_failed', undefined, {}), 'Not undone: Invalid router: name: too long'],
  ])('refusals are explained (%#)', async (e, msg) => {
    routes({ 'GET /api/audit/c1': entry, 'GET /api/routers/r1': { name: 'Main' }, 'POST /api/audit/c1/revert': e });
    const { err, exit } = io();
    await expect(run('revert', 'c1', '--yes')).rejects.toThrow('exit');
    expect(exit).toHaveBeenCalledWith(1);
    expect(err.join('\n')).toContain(msg);
  });

  it('a value stored as null reads "not set", as in the dashboard', async () => {
    const sec = { ...entry, details: { id: 'r1', changes: [{ field: 'securityEnabled', before: null, after: true }] } };
    routes({ 'GET /api/audit/c1': sec, 'GET /api/routers/r1': { name: 'Main' }, 'POST /api/audit/c1/revert': ok });
    const { out } = io();
    await run('revert', 'c1', '--yes');
    expect(out.join('\n')).toContain('securityEnabled: true -> not set');
  });

  it('an entry already undone is not posted and names the entry that undid it', async () => {
    routes({ 'GET /api/audit/c1': { ...entry, revertedBy: ['c9'] }, 'GET /api/routers/r1': { name: 'Main' } });
    const { err, exit } = io();
    await expect(run('revert', 'c1', '--yes')).rejects.toThrow('exit');
    expect(exit).toHaveBeenCalledWith(1);
    expect(err.join('\n')).toContain('Entry c1 was already undone by c9 (routerly audit show c9). Nothing was changed.');
    expect(posts()).toEqual([]);
  });

  it('an entry without changes is not posted', async () => {
    routes({ 'GET /api/audit/e2': sampleEntries[1] });
    const { err } = io();
    await expect(run('revert', 'e2', '--yes')).rejects.toThrow('exit');
    expect(err.join('\n')).toContain('Entry e2 records no configuration change: nothing to undo.');
    expect(posts()).toEqual([]);
  });

  it('404 on the entry: clear message, no POST', async () => {
    routes({ 'GET /api/audit/x': new ApiError(404, 'Not found') });
    const { err } = io();
    await expect(run('revert', 'x', '--yes')).rejects.toThrow('exit');
    expect(err.join('\n')).toContain('Audit entry x not found (or not visible to you).');
    expect(posts()).toEqual([]);
  });

  it('operator without audit:read: undoes a router change without the summary', async () => {
    routes({ 'GET /api/audit/c1': new ApiError(403, 'Forbidden'), 'POST /api/audit/c1/revert': ok });
    const { out, err } = io();
    await run('revert', 'c1', '--yes');
    expect(err.join('\n')).toContain('You cannot read audit entries (audit:read): undoing entry c1 without a summary.');
    expect(out.join('\n')).toContain('Undone c1.');
  });

  it('operator without audit:read on settings: the POST 403 is explained', async () => {
    routes({ 'GET /api/audit/c1': new ApiError(403, 'Forbidden'), 'POST /api/audit/c1/revert': new ApiError(403, 'Forbidden: settings:write required', 'forbidden', undefined, {}) });
    const { err, exit } = io();
    await expect(run('revert', 'c1', '--yes')).rejects.toThrow('exit');
    expect(exit).toHaveBeenCalledWith(1);
    expect(err.join('\n')).toContain('Not undone: Forbidden: settings:write required');
  });

  it('--json needs --yes: nothing posted, stdout empty', async () => {
    setTty(true);
    const { out, err, exit } = io();
    await expect(run('revert', 'c1', '--json')).rejects.toThrow('exit');
    expect(exit).toHaveBeenCalledWith(1);
    expect(out).toEqual([]);
    expect(err.join('\n')).toContain('--json needs --yes');
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('--json --yes prints only the API answer on stdout', async () => {
    routes({ 'GET /api/audit/c1': entry, 'GET /api/routers/r1': { name: 'Main' }, 'POST /api/audit/c1/revert': ok });
    const { out } = io();
    await run('revert', 'c1', '--json', '--yes');
    expect(JSON.parse(out.join('\n'))).toEqual(ok);
  });

  it('--json --yes with the security refusal prints the error body and does not ask', async () => {
    setTty(true);
    const body = { error: 'security_disable_unconfirmed', message: 'Turning security off', revertOf: 'c1' };
    routes({ 'GET /api/audit/c1': entry, 'GET /api/routers/r1': { name: 'Main' }, 'POST /api/audit/c1/revert': new ApiError(422, 'x', 'security_disable_unconfirmed', undefined, body) });
    const { out, exit } = io();
    await expect(run('revert', 'c1', '--json', '--yes')).rejects.toThrow('exit');
    expect(exit).toHaveBeenCalledWith(1);
    expect(JSON.parse(out.join('\n'))).toEqual(body);
    expect(posts()).toHaveLength(1);
    expect(mockAsk).not.toHaveBeenCalled();
  });
});
