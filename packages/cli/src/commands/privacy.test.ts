import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { mockApi } = vi.hoisted(() => ({ mockApi: vi.fn() }));

vi.mock('../api.js', () => ({
  api: mockApi,
  ApiError: class ApiError extends Error {
    status: number;
    constructor(status: number, message: string) { super(message); this.status = status; this.name = 'ApiError'; }
  },
}));
vi.mock('../store.js', () => ({
  getCurrentAccount: vi.fn().mockResolvedValue({ alias: 't', serverUrl: 'http://localhost:3000', email: 'a@b.c', token: 'jwt', expiresAt: Date.now() + 3_600_000 }),
}));

import { makeConnectionsCommand } from './connections.js';
import { makeModelCommand } from './model.js';
import { makeProfilesCommand } from './profiles.js';
import { makeRouterCommand } from './router.js';
import { readPrivacyArg, formatRequirements, printPrivacy } from '../lib/privacy.js';

const decl = { retention: { value: 'zero', source: 'verified', verifiedAt: '2026-05-01' } };
const declJson = JSON.stringify(decl);
const routerRow = { id: 'r1', name: 'my-api', models: [{ modelId: 'm1' }], tokens: [], members: [], policies: [] };

let out: string[]; let err: string[];
let exitSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  out = []; err = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...a) => { err.push(a.join(' ')); });
  exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
});
afterEach(() => { vi.restoreAllMocks(); mockApi.mockReset(); });

const run = (make: () => any, ...args: string[]) => { const c = make(); c.exitOverride(); return c.parseAsync(['node', 'routerly', ...args]); };

describe('readPrivacyArg', () => {
  it('parses inline JSON', () => {
    expect(readPrivacyArg('{"a":1}')).toEqual({ a: 1 });
  });
  it('reads @file', () => {
    const f = join(mkdtempSync(join(process.env['RTR_TMP'] ?? tmpdir(), 'priv-')), 'p.json');
    writeFileSync(f, declJson);
    expect(readPrivacyArg(`@${f}`)).toEqual(decl);
  });
  it('throws a readable error on bad JSON and on a missing file', () => {
    expect(() => readPrivacyArg('{nope')).toThrow(/Invalid privacy JSON/);
    expect(() => readPrivacyArg('@/nonexistent/p.json')).toThrow(/Cannot read privacy file/);
  });
  it('formatRequirements summarises active flags', () => {
    expect(formatRequirements({ zeroRetention: true, regions: ['eu', 'ch'], verifiedOnly: true })).toBe('zero-retention, regions=eu,ch, verified-only');
  });
  it('printPrivacy flags an expired claim and prints unknown for undeclared properties', () => {
    printPrivacy({ retention: { value: 'zero', source: 'operator', verifiedAt: '2020-01-01' } });
    const text = out.join('\n');
    expect(text).toContain('EXPIRED');
    expect(text).toContain('training');
    expect(text).toContain('unknown');
  });
});

describe('connections --privacy', () => {
  it('add sends the parsed privacy', async () => {
    mockApi.mockResolvedValueOnce({ id: 'c1', providerId: 'openai', label: 'x', enabled: true });
    await run(makeConnectionsCommand, 'add', '--provider-id', 'openai', '--api-key', 'sk', '--privacy', declJson);
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/connections', expect.objectContaining({ privacy: decl }));
  });
  it('add with invalid JSON: stderr message, exit 1, no API call', async () => {
    await expect(run(makeConnectionsCommand, 'add', '--provider-id', 'openai', '--api-key', 'sk', '--privacy', '{bad')).rejects.toThrow('exit');
    expect(err.join('\n')).toMatch(/--privacy: Invalid privacy JSON/);
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(mockApi).not.toHaveBeenCalled();
  });
  it('edit --clear-privacy PATCHes privacy:null', async () => {
    mockApi.mockResolvedValueOnce({ id: 'c1', providerId: 'openai', label: 'x', enabled: true });
    await run(makeConnectionsCommand, 'edit', 'c1', '--clear-privacy');
    expect(mockApi).toHaveBeenCalledWith('PATCH', '/api/connections/c1', { privacy: null });
  });
  it('edit --privacy replaces the declaration', async () => {
    mockApi.mockResolvedValueOnce({ id: 'c1', providerId: 'openai', label: 'x', enabled: true });
    await run(makeConnectionsCommand, 'edit', 'c1', '--privacy', declJson);
    expect(mockApi).toHaveBeenCalledWith('PATCH', '/api/connections/c1', { privacy: decl });
  });
  it('edit rejects --privacy together with --clear-privacy (exit 1)', async () => {
    await expect(run(makeConnectionsCommand, 'edit', 'c1', '--privacy', declJson, '--clear-privacy')).rejects.toThrow('exit');
    expect(err.join('\n')).toContain('mutually exclusive');
    expect(mockApi).not.toHaveBeenCalled();
  });
  it('show prints the Privacy block', async () => {
    mockApi.mockResolvedValueOnce([{ id: 'c1', providerId: 'openai', label: 'Main', enabled: true, privacy: decl }]);
    await run(makeConnectionsCommand, 'show', 'c1');
    expect(out.join('\n')).toContain('Privacy');
    expect(out.join('\n')).toContain('retention');
  });
});

describe('model --privacy', () => {
  const existing = { id: 'gpt-4o', provider: 'openai', endpoint: 'https://x/v1', cost: { inputPerMillion: 1, outputPerMillion: 2 } };
  it('edit --clear-privacy PUTs privacy:null', async () => {
    mockApi.mockResolvedValueOnce([existing]).mockResolvedValueOnce(existing);
    await run(makeModelCommand, 'edit', 'gpt-4o', '--clear-privacy');
    expect(mockApi).toHaveBeenLastCalledWith('PUT', '/api/models/gpt-4o', expect.objectContaining({ privacy: null }));
  });
  it('edit --privacy sends the override', async () => {
    mockApi.mockResolvedValueOnce([existing]).mockResolvedValueOnce(existing);
    await run(makeModelCommand, 'edit', 'gpt-4o', '--privacy', declJson);
    expect(mockApi).toHaveBeenLastCalledWith('PUT', '/api/models/gpt-4o', expect.objectContaining({ privacy: decl }));
  });
  it('edit with invalid JSON: stderr, exit 1, no API call', async () => {
    await expect(run(makeModelCommand, 'edit', 'gpt-4o', '--privacy', '[')).rejects.toThrow('exit');
    expect(err.join('\n')).toMatch(/--privacy:/);
    expect(mockApi).not.toHaveBeenCalled();
  });
  it('edit rejects both flags', async () => {
    await expect(run(makeModelCommand, 'edit', 'gpt-4o', '--privacy', declJson, '--clear-privacy')).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });
  it('show prints own and effective privacy', async () => {
    mockApi.mockResolvedValue([{ ...existing, effectivePrivacy: decl }]);
    await run(makeModelCommand, 'show', 'gpt-4o');
    const text = out.join('\n');
    expect(text).toContain('Privacy (own override)');
    expect(text).toContain('Privacy (effective)');
    expect(text).toContain('not a verification')
    expect(text).toContain('router privacy show')
  });
});

describe('profiles --privacy-requirements', () => {
  const profile = { id: 'p1', kind: 'routing', label: 'EU', version: 1, builtin: false };
  it('create sends the requirements', async () => {
    mockApi.mockResolvedValueOnce(profile);
    await run(makeProfilesCommand, 'create', '--kind', 'routing', '--label', 'EU', '--privacy-requirements', '{"regions":["eu"]}');
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/profiles', expect.objectContaining({ privacyRequirements: { regions: ['eu'] } }));
  });
  it('create on a non-routing kind: stderr + exit 1', async () => {
    await expect(run(makeProfilesCommand, 'create', '--kind', 'security', '--label', 'S', '--privacy-requirements', '{}')).rejects.toThrow('exit');
    expect(err.join('\n')).toContain('only applies to routing profiles');
    expect(mockApi).not.toHaveBeenCalled();
  });
  it('update --clear-privacy-requirements PATCHes null', async () => {
    mockApi.mockResolvedValueOnce(profile);
    await run(makeProfilesCommand, 'update', 'p1', '--clear-privacy-requirements');
    expect(mockApi).toHaveBeenCalledWith('PATCH', '/api/profiles/p1', { privacyRequirements: null });
  });
  it('update rejects both flags (exit 1)', async () => {
    await expect(run(makeProfilesCommand, 'update', 'p1', '--privacy-requirements', '{}', '--clear-privacy-requirements')).rejects.toThrow('exit');
    expect(err.join('\n')).toContain('mutually exclusive');
  });
  it('create --json output stays parseable', async () => {
    mockApi.mockResolvedValueOnce(profile);
    await run(makeProfilesCommand, 'create', '--kind', 'routing', '--label', 'EU', '--privacy-requirements', '{"noTraining":true}', '--json');
    expect(JSON.parse(out.join('\n')).id).toBe('p1');
  });
});

describe('router privacy', () => {
  const diag = {
    requirements: { effective: { zeroRetention: true }, router: { zeroRetention: true }, active: true },
    destinations: [{ modelId: 'm1', role: 'candidate', eligible: false, reasons: ['retention_unknown'], claims: {} }],
  };
  it('show --json prints exactly the diagnostics, parseable', async () => {
    mockApi.mockResolvedValueOnce([routerRow]).mockResolvedValueOnce(diag);
    await run(makeRouterCommand, 'privacy', 'show', 'my-api', '--json');
    expect(mockApi).toHaveBeenLastCalledWith('GET', '/api/routers/r1/privacy');
    expect(JSON.parse(out.join('\n'))).toEqual(diag);
  });
  it('show prints the destination table with reasons', async () => {
    mockApi.mockResolvedValueOnce([routerRow]).mockResolvedValueOnce(diag);
    await run(makeRouterCommand, 'privacy', 'show', 'my-api');
    const text = out.join('\n');
    expect(text).toContain('retention_unknown');
    expect(text).toContain('m1');
  });
  it('show on an unknown router: stderr, exit 1', async () => {
    mockApi.mockResolvedValueOnce([routerRow]);
    await expect(run(makeRouterCommand, 'privacy', 'show', 'nope')).rejects.toThrow('exit');
    expect(err.join('\n')).toContain('not found');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });
  it('set maps flags to a requirements object (Commander --no-training-use -> noTraining)', async () => {
    mockApi.mockResolvedValueOnce([routerRow]).mockResolvedValueOnce({ ...routerRow, privacyRequirements: { zeroRetention: true, noTraining: true, regions: ['eu', 'ch'], verifiedOnly: true } });
    await run(makeRouterCommand, 'privacy', 'set', 'my-api', '--zero-retention', '--no-training-use', '--regions', 'eu, ch', '--verified-only');
    expect(mockApi).toHaveBeenLastCalledWith('PUT', '/api/routers/r1', {
      name: 'my-api', models: routerRow.models,
      privacyRequirements: { zeroRetention: true, noTraining: true, regions: ['eu', 'ch'], verifiedOnly: true },
    });
  });
  it('set with no option: stderr, exit 1, nothing sent', async () => {
    await expect(run(makeRouterCommand, 'privacy', 'set', 'my-api')).rejects.toThrow('exit');
    expect(err.join('\n')).toContain('nothing to set');
    expect(mockApi).not.toHaveBeenCalled();
  });
  it('set --from-file with a non-object file: stderr, exit 1', async () => {
    const f = join(mkdtempSync(join(process.env['RTR_TMP'] ?? tmpdir(), 'priv-')), 'a.json');
    writeFileSync(f, '[1]');
    await expect(run(makeRouterCommand, 'privacy', 'set', 'my-api', '--from-file', f)).rejects.toThrow('exit');
    expect(err.join('\n')).toContain('must contain a JSON object');
  });
  it('set --json prints the saved router, parseable', async () => {
    const saved = { ...routerRow, privacyRequirements: { zeroRetention: true } };
    mockApi.mockResolvedValueOnce([routerRow]).mockResolvedValueOnce(saved);
    await run(makeRouterCommand, 'privacy', 'set', 'my-api', '--zero-retention', '--json');
    expect(JSON.parse(out.join('\n'))).toEqual(saved);
  });
  it('clear PUTs privacyRequirements:null', async () => {
    mockApi.mockResolvedValueOnce([routerRow]).mockResolvedValueOnce(routerRow);
    await run(makeRouterCommand, 'privacy', 'clear', 'my-api');
    expect(mockApi).toHaveBeenLastCalledWith('PUT', '/api/routers/r1', { name: 'my-api', models: routerRow.models, privacyRequirements: null });
  });
  it('an API failure goes to stderr with exit 1', async () => {
    mockApi.mockResolvedValueOnce([routerRow]).mockRejectedValueOnce(new Error('boom'));
    await expect(run(makeRouterCommand, 'privacy', 'show', 'my-api')).rejects.toThrow('exit');
    expect(err.join('\n')).toContain('boom');
  });
});
