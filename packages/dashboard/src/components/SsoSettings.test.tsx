import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../api', () => ({ getSsoConfig: vi.fn(), saveSsoConfig: vi.fn(), testSso: vi.fn(), getRoles: vi.fn(), getRouters: vi.fn() }));
vi.mock('../AuthContext', () => ({ useAuth: vi.fn() }));

import { SsoSettings } from './SsoSettings';
import { getSsoConfig, saveSsoConfig, testSso, getRoles, getRouters } from '../api';
import { useAuth } from '../AuthContext';

const m = <T,>(f: unknown) => vi.mocked(f as (...a: unknown[]) => Promise<T>);
const cfg = { enabled: true, issuer: 'https://idp', clientId: 'rtr', clientSecretSet: true, groupsClaim: 'groups', redirectUri: 'http://h/api/auth/sso/callback', mappings: [{ group: 'eng', roleId: 'viewer', routerIds: ['support'] }] };
const as = (perms: string[]) => vi.mocked(useAuth).mockReturnValue({ can: (p: string) => perms.includes(p) } as never);

beforeEach(() => {
  vi.clearAllMocks();
  m(getSsoConfig).mockResolvedValue(cfg);
  m(getRoles).mockResolvedValue([{ id: 'viewer', name: 'Viewer' }, { id: 'admin', name: 'Admin' }]);
  m(getRouters).mockResolvedValue([{ id: 'support', name: 'Support' }]);
  m(saveSsoConfig).mockResolvedValue(cfg);
});

describe('SsoSettings', () => {
  it('shows the redirect URI and the mapping, never the secret', async () => {
    as(['settings:read', 'settings:write']);
    render(<SsoSettings />);
    expect(await screen.findByDisplayValue('eng')).toBeTruthy();
    expect(screen.getByText('http://h/api/auth/sso/callback')).toBeTruthy();
    expect((screen.getByLabelText('Client secret') as HTMLInputElement).value).toBe('');
  });

  it('saves the whole config; the secret is sent only when typed', async () => {
    as(['settings:read', 'settings:write']);
    render(<SsoSettings />);
    await screen.findByDisplayValue('eng');
    await userEvent.click(screen.getByRole('button', { name: /^Save$/ }));
    await waitFor(() => expect(saveSsoConfig).toHaveBeenCalled());
    const body = m(saveSsoConfig).mock.calls[0]![0] as Record<string, unknown>;
    expect(body).toMatchObject({ enabled: true, issuer: 'https://idp', mappings: [{ group: 'eng', roleId: 'viewer', routerIds: ['support'] }] });
    expect(body).not.toHaveProperty('clientSecret');
    expect(body).not.toHaveProperty('redirectUri');
  });

  it('shows the service field errors under the rule', async () => {
    as(['settings:read', 'settings:write']);
    m(saveSsoConfig).mockRejectedValue(Object.assign(new Error('Unknown role "x"'), { fields: [{ path: 'mappings.0.roleId', message: 'Unknown role "x"' }] }));
    render(<SsoSettings />);
    await screen.findByDisplayValue('eng');
    await userEvent.click(screen.getByRole('button', { name: /^Save$/ }));
    expect((await screen.findAllByText('Unknown role "x"')).length).toBeGreaterThan(0);
  });

  it('read-only user: fields disabled, no save, no add or remove', async () => {
    as(['settings:read']);
    render(<SsoSettings />);
    await screen.findByDisplayValue('eng');
    expect((screen.getByLabelText('Issuer URL') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: /^Save$/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: /Add rule/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Remove the rule/ })).toBeNull();
  });

  it('test connection reports the result', async () => {
    as(['settings:read', 'settings:write']);
    m(testSso).mockResolvedValue({ ok: true, issuer: 'https://idp', authorizationEndpoint: 'x' });
    render(<SsoSettings />);
    await screen.findByDisplayValue('eng');
    await userEvent.click(screen.getByRole('button', { name: /Test connection/ }));
    expect(await screen.findByText(/answers and publishes/)).toBeTruthy();
  });
});
