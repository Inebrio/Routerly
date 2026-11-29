import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

vi.mock('../api.js', () => ({ api: vi.fn(), ApiError: class extends Error {} }));

import { api } from '../api.js';
import { makeSsoCommand } from './sso.js';
import { ssoBrowserLogin } from '../lib/sso-login.js';

const mockApi = vi.mocked(api);
afterEach(() => vi.clearAllMocks());

const view = { id: 'kc', label: 'Keycloak', type: 'keycloak', enabled: true, params: { serverUrl: 'https://idp', realm: 'corp' }, clientId: 'rtr', clientSecretSet: true, defaultRoleId: 'viewer', redirectUri: 'http://h/api/auth/sso/callback', sessionMaxHours: 12, linkedAccounts: 2, lastTest: { ok: true, at: '2026-11-24T10:00:00Z', message: 'Discovery document read' }, mappings: [{ group: 'eng', roleId: 'operator', routerIds: ['support'] }] };
const run = (...a: string[]) => { const c = makeSsoCommand(); c.exitOverride(); return c.parseAsync(['node', 'sso', ...a]); };
const out = () => { const lines: string[] = []; vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' '))); return lines; };
const exitMock = () => vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);

beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {}); });

describe('sso commands', () => {
  it('types lists every type with its fields', async () => {
    const lines = out();
    await run('types');
    const text = lines.join('\n');
    for (const t of ['microsoft', 'azure-b2c', 'cognito', 'google', 'keycloak', 'okta', 'github', 'oidc', 'oauth2']) expect(text).toContain(t);
    expect(text).toContain('--tenant-id*');
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('list shows one row per system', async () => {
    mockApi.mockResolvedValueOnce([view, { ...view, id: 'g', label: 'Google', type: 'google', enabled: false, lastTest: undefined }]);
    const lines = out();
    await run('list');
    const text = lines.join('\n');
    expect(text).toContain('Keycloak');
    expect(text).toContain('Google');
    expect(text).toContain('never');
  });

  it('show prints mapping, last test and redirect URI, never a secret', async () => {
    mockApi.mockResolvedValueOnce({ ...view, publicUrlWarning: true });
    const lines = out();
    await run('show', 'kc');
    const text = lines.join('\n');
    expect(mockApi.mock.calls[0]).toEqual(['GET', '/api/sso/providers/kc']);
    for (const s of ['eng', 'operator', '/api/auth/sso/callback', 'Discovery document read', 'service configure --public-url']) expect(text).toContain(s);
  });

  it('add sends the type fields from options and from --param; the secret goes in the body, the system is created disabled', async () => {
    mockApi.mockResolvedValueOnce(view);
    await run('add', 'kc', '--type', 'keycloak', '--server-url', 'https://idp', '--param', 'realm=corp', '--client-id', 'rtr', '--client-secret', 's3', '--default-role', 'viewer', '--session-max-hours', '8');
    const [method, path, body] = mockApi.mock.calls[0]!;
    expect([method, path]).toEqual(['POST', '/api/sso/providers']);
    expect(body).toEqual({ id: 'kc', type: 'keycloak', label: 'Keycloak', params: { serverUrl: 'https://idp', realm: 'corp' }, clientId: 'rtr', clientSecret: 's3', defaultRoleId: 'viewer', sessionMaxHours: 8 });
  });

  it('add without --client-id, and a session limit out of range, are refused before any call', async () => {
    const exit = exitMock();
    await expect(run('add', 'x', '--type', 'oidc', '--issuer', 'https://i')).rejects.toThrow('exit');
    for (const bad of ['0', '721', 'x']) await expect(run('add', 'x', '--type', 'oidc', '--client-id', 'c', '--session-max-hours', bad)).rejects.toThrow('exit');
    expect(mockApi).not.toHaveBeenCalled();
    exit.mockRestore();
  });

  it('set sends only what changed; --no-default-role sends null; --enable turns it on', async () => {
    mockApi.mockResolvedValueOnce(view);
    await run('set', 'kc', '--no-default-role', '--enable', '--label', 'Corp');
    expect(mockApi.mock.calls[0]).toEqual(['PATCH', '/api/sso/providers/kc', { label: 'Corp', defaultRoleId: null, enabled: true }]);
  });

  it('set with nothing to change fails; enable/disable are shortcuts', async () => {
    const exit = exitMock();
    await expect(run('set', 'kc')).rejects.toThrow('exit');
    exit.mockRestore();
    mockApi.mockResolvedValue({});
    await run('disable', 'kc');
    expect(mockApi.mock.calls[0]).toEqual(['PATCH', '/api/sso/providers/kc', { enabled: false }]);
  });

  it('remove asks for --yes and names the accounts that will be suspended', async () => {
    mockApi.mockResolvedValueOnce(view);
    const errs: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a) => errs.push(a.join(' ')));
    const exit = exitMock();
    await expect(run('remove', 'kc')).rejects.toThrow('exit');
    expect(errs.join(' ')).toContain('2 linked account(s)');
    expect(mockApi).toHaveBeenCalledTimes(1);
    exit.mockRestore();
    mockApi.mockResolvedValueOnce(view).mockResolvedValueOnce(undefined);
    await run('remove', 'kc', '--yes');
    expect(mockApi.mock.calls[2]).toEqual(['DELETE', '/api/sso/providers/kc']);
  });

  it('test prints the result; a failed test exits 1 with the reason', async () => {
    mockApi.mockResolvedValueOnce({ ok: true, message: 'Discovery document read' });
    await run('test', 'kc');
    expect(mockApi.mock.calls[0]).toEqual(['POST', '/api/sso/providers/kc/test', {}]);
    mockApi.mockResolvedValueOnce({ ok: false, message: 'Identity provider unreachable (127.0.0.1:1)' });
    const errs: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a) => errs.push(a.join(' ')));
    const exit = exitMock();
    await expect(run('test', 'kc')).rejects.toThrow('exit');
    expect(errs.join(' ')).toContain('unreachable');
    exit.mockRestore();
  });

  it('map add replaces the rule of the group on that system', async () => {
    mockApi.mockResolvedValueOnce(view).mockResolvedValueOnce(view);
    await run('map', 'add', 'kc', 'eng', '--role', 'admin');
    const [method, path, body] = mockApi.mock.calls[1]!;
    expect([method, path]).toEqual(['PATCH', '/api/sso/providers/kc']);
    expect(body).toEqual({ mappings: [{ group: 'eng', roleId: 'admin', routerIds: [] }] });
  });

  it('map remove of an unknown group fails', async () => {
    mockApi.mockResolvedValueOnce(view);
    const exit = exitMock();
    await expect(run('map', 'remove', 'kc', 'ghost')).rejects.toThrow('exit');
    exit.mockRestore();
  });
});

describe('device login switch (ROUT-827)', () => {
  it('set --device-login on|off sends the boolean; show and --json report it', async () => {
    mockApi.mockResolvedValue(view);
    await run('set', 'kc', '--device-login', 'on');
    await run('set', 'kc', '--device-login', 'off');
    expect(mockApi.mock.calls.map((c) => c[2])).toEqual([{ deviceLogin: true }, { deviceLogin: false }]);
    const lines = out();
    await run('show', 'kc');
    expect(lines.join('\n')).toMatch(/Device login\S*\s+\S*off/);
    mockApi.mockResolvedValue({ ...view, deviceLogin: true });
    await run('show', 'kc');
    expect(lines.join('\n')).toContain('--sso --device');
    lines.length = 0;
    await run('show', 'kc', '--json');
    expect(JSON.parse(lines.join('\n')).deviceLogin).toBe(true);
  });

  it('add --device-login on is stored; any other value is an error', async () => {
    mockApi.mockResolvedValue(view);
    await run('add', 'kc', '--type', 'oidc', '--issuer', 'https://idp', '--client-id', 'c', '--device-login', 'on');
    expect(mockApi.mock.calls[0]![2]).toMatchObject({ deviceLogin: true });
    exitMock();
    mockApi.mockClear();
    await expect(run('set', 'kc', '--device-login', 'yes')).rejects.toThrow('exit');
    expect(mockApi).not.toHaveBeenCalled();
  });
});

describe('ssoBrowserLogin (loopback return)', () => {
  it('resolves with the ticket the service puts on the return address', async () => {
    const p = ssoBrowserLogin('http://svc', undefined, url => {
      const back = new URL(new URL(url).searchParams.get('return')!);
      back.searchParams.set('sso_ticket', 'T123');
      void fetch(back);
    });
    await expect(p).resolves.toBe('T123');
  });
  it('rejects with the IdP error message', async () => {
    const p = ssoBrowserLogin('http://svc', undefined, url => {
      const back = new URL(new URL(url).searchParams.get('return')!);
      back.searchParams.set('sso_error', 'sso_no_group');
      back.searchParams.set('sso_message', 'groups not mapped');
      void fetch(back);
    });
    await expect(p).rejects.toThrow('groups not mapped');
  });
  it('shows the unreachable identity provider message from the service', async () => {
    const p = ssoBrowserLogin('http://svc', undefined, url => {
      const back = new URL(new URL(url).searchParams.get('return')!);
      back.searchParams.set('sso_error', 'sso_unreachable');
      back.searchParams.set('sso_message', 'Identity provider unreachable (idp:8080): ECONNREFUSED');
      void fetch(back);
    });
    await expect(p).rejects.toThrow(/unreachable \(idp:8080\)/);
  });
});

describe('sso commands with LDAP (ROUT-825)', () => {
  const dir = { ...view, id: 'dir', label: 'Directory', type: 'ldap', params: { serverUrl: 'ldaps://dir', baseDn: 'dc=x', caCertificate: '-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----' }, clientId: 'cn=svc,dc=x', publicUrlWarning: true };

  it('show names bind DN and bind password and hides the redirect URI and the certificate', async () => {
    mockApi.mockResolvedValueOnce(dir);
    const lines = out();
    await run('show', 'dir');
    const text = lines.join('\n');
    for (const s of ['Bind DN', 'Bind password', 'cn=svc,dc=x', 'memberOf']) expect(text).toContain(s);
    for (const s of ['Redirect', 'public-url', 'BEGIN CERTIFICATE', 'Client ']) expect(text).not.toContain(s);
  });

  it('add reads --ca-certificate @file', async () => {
    const { writeFileSync, mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const file = `${mkdtempSync(`${tmpdir()}/ca-`)}/ca.pem`;
    writeFileSync(file, 'PEM');
    mockApi.mockResolvedValueOnce(dir);
    await run('add', 'dir', '--type', 'ldap', '--server-url', 'ldaps://dir', '--base-dn', 'dc=x', '--client-id', 'cn=svc', '--client-secret', 's', '--ca-certificate', `@${file}`);
    expect(mockApi.mock.calls[0]![2]).toMatchObject({ type: 'ldap', params: { serverUrl: 'ldaps://dir', baseDn: 'dc=x', caCertificate: 'PEM' } });
  });
});
