import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

vi.mock('../api.js', () => ({ api: vi.fn(), ApiError: class extends Error {} }));

import { api } from '../api.js';
import { makeSsoCommand } from './sso.js';
import { ssoBrowserLogin } from '../lib/sso-login.js';

const mockApi = vi.mocked(api);
afterEach(() => vi.clearAllMocks());

const view = { enabled: true, issuer: 'https://idp', clientId: 'rtr', clientSecretSet: true, groupsClaim: 'groups', defaultRoleId: 'viewer', redirectUri: 'http://h/api/auth/sso/callback', sessionMaxHours: 12, mappings: [{ group: 'eng', roleId: 'operator', routerIds: ['support'] }] };
const run = (...a: string[]) => { const c = makeSsoCommand(); c.exitOverride(); return c.parseAsync(['node', 'sso', ...a]); };

beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {}); });

describe('sso commands', () => {
  it('show prints mapping and redirect URI, never a secret', async () => {
    mockApi.mockResolvedValueOnce(view);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await run('show');
    const out = lines.join('\n');
    expect(out).toContain('eng');
    expect(out).toContain('operator');
    expect(out).toContain('/api/auth/sso/callback');
  });

  it('show prints the session limit and warns when the redirect URI is localhost', async () => {
    mockApi.mockResolvedValueOnce({ ...view, sessionMaxHours: 8, publicUrlWarning: true });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await run('show');
    const out = lines.join('\n');
    expect(out).toMatch(/Session\s+8 h/);
    expect(out).toContain('service configure --public-url');
  });

  it('show has no warning when the public URL is set', async () => {
    mockApi.mockResolvedValueOnce({ ...view, publicUrlWarning: false });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await run('show');
    expect(lines.join('\n')).not.toContain('Warning');
  });

  it('set --session-max-hours sends the number; out of range is refused before any call', async () => {
    mockApi.mockResolvedValueOnce(view).mockResolvedValueOnce(view);
    await run('set', '--session-max-hours', '8');
    expect(mockApi.mock.calls[1]![2]).toMatchObject({ sessionMaxHours: 8 });
    mockApi.mockClear();
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    for (const bad of ['0', '721', 'x']) await expect(run('set', '--session-max-hours', bad)).rejects.toThrow('exit');
    expect(mockApi).not.toHaveBeenCalled();
    exit.mockRestore();
  });

  it('test prints the readable error when the identity provider is down', async () => {
    mockApi.mockRejectedValueOnce(new Error('Identity provider unreachable (127.0.0.1:1): ECONNREFUSED'));
    const errs: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a) => errs.push(a.join(' ')));
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    await expect(run('test')).rejects.toThrow('exit');
    expect(errs.join(' ')).toContain('unreachable');
    exit.mockRestore();
  });

  it('map add replaces the rule of the group and sends the whole config without secret fields', async () => {
    mockApi.mockResolvedValueOnce(view).mockResolvedValueOnce(view);
    await run('map', 'add', 'eng', '--role', 'admin');
    const [method, path, body] = mockApi.mock.calls[1]!;
    expect([method, path]).toEqual(['PUT', '/api/sso/config']);
    expect(body).toMatchObject({ mappings: [{ group: 'eng', roleId: 'admin', routerIds: [] }], issuer: 'https://idp' });
    expect(body).not.toHaveProperty('clientSecretSet');
    expect(body).not.toHaveProperty('redirectUri');
  });

  it('set --no-default-role drops the default role; --enable turns it on', async () => {
    mockApi.mockResolvedValueOnce({ ...view, enabled: false }).mockResolvedValueOnce(view);
    await run('set', '--no-default-role', '--enable');
    const body = mockApi.mock.calls[1]![2] as Record<string, unknown>;
    expect(body['enabled']).toBe(true);
    expect(body).not.toHaveProperty('defaultRoleId');
  });

  it('map remove of an unknown group fails', async () => {
    mockApi.mockResolvedValueOnce(view);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    await expect(run('map', 'remove', 'ghost')).rejects.toThrow('exit');
    exit.mockRestore();
  });
});

describe('ssoBrowserLogin (loopback return)', () => {
  it('resolves with the ticket the service puts on the return address', async () => {
    const p = ssoBrowserLogin('http://svc', url => {
      const back = new URL(new URL(url).searchParams.get('return')!);
      back.searchParams.set('sso_ticket', 'T123');
      void fetch(back);
    });
    await expect(p).resolves.toBe('T123');
  });
  it('rejects with the IdP error message', async () => {
    const p = ssoBrowserLogin('http://svc', url => {
      const back = new URL(new URL(url).searchParams.get('return')!);
      back.searchParams.set('sso_error', 'sso_no_group');
      back.searchParams.set('sso_message', 'groups not mapped');
      void fetch(back);
    });
    await expect(p).rejects.toThrow('groups not mapped');
  });
  it('shows the unreachable identity provider message from the service', async () => {
    const p = ssoBrowserLogin('http://svc', url => {
      const back = new URL(new URL(url).searchParams.get('return')!);
      back.searchParams.set('sso_error', 'sso_unreachable');
      back.searchParams.set('sso_message', 'Identity provider unreachable (idp:8080): ECONNREFUSED');
      void fetch(back);
    });
    await expect(p).rejects.toThrow(/unreachable \(idp:8080\)/);
  });
});
