import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router-dom';

vi.mock('../api', () => ({ getSsoProviders: vi.fn(), updateSsoProvider: vi.fn(), deleteSsoProvider: vi.fn(), getLocalLogin: vi.fn(), setLocalLogin: vi.fn() }));
vi.mock('../AuthContext', () => ({ useAuth: vi.fn() }));

import { AccessPage } from './AccessPage';
import { getSsoProviders, updateSsoProvider, deleteSsoProvider, getLocalLogin, setLocalLogin } from '../api';
import { useAuth } from '../AuthContext';
import i18n from '../i18n';

const mGet = vi.mocked(getSsoProviders as () => Promise<unknown>);
const mUpdate = vi.mocked(updateSsoProvider as (...a: unknown[]) => Promise<unknown>);
const mDelete = vi.mocked(deleteSsoProvider as (...a: unknown[]) => Promise<unknown>);
const mLocal = vi.mocked(getLocalLogin as () => Promise<unknown>);
const mSetLocal = vi.mocked(setLocalLogin as (...a: unknown[]) => Promise<unknown>);

const kc = { id: 'kc', label: 'Corp Keycloak', type: 'keycloak', enabled: true, params: {}, clientId: 'c', mappings: [], clientSecretSet: true, redirectUri: 'http://h/cb', publicUrlWarning: false, linkedAccounts: 3, lastTest: { ok: true, at: '2026-11-24T10:00:00Z', message: 'Discovery document read' } };
const ms = { ...kc, id: 'ms', label: 'Entra', type: 'microsoft', enabled: false, linkedAccounts: 0, lastTest: undefined };
const bad = { ...kc, id: 'gh', label: 'GitHub org', type: 'github', lastTest: { ok: false, at: '2026-11-24T10:00:00Z', message: 'unreachable' } };

function setAuth(perms: string[]) { vi.mocked(useAuth).mockReturnValue({ can: (p: string) => perms.includes(p) } as unknown as ReturnType<typeof useAuth>); }
const renderPage = () => render(<MemoryRouter><AccessPage /></MemoryRouter>);

beforeEach(() => {
  vi.clearAllMocks();
  mGet.mockResolvedValue([kc, ms, bad]);
  mLocal.mockResolvedValue({ localLogin: 'enabled', canDisable: true });
  setAuth(['settings:read', 'settings:write']);
});

describe('AccessPage', () => {
  it('lists the systems with type, state, accounts and last test (passed, failed, never)', async () => {
    renderPage();
    expect(await screen.findByText('Corp Keycloak')).toBeInTheDocument();
    expect(screen.getByText('Entra')).toBeInTheDocument();
    expect(screen.getByText('Passed')).toBeInTheDocument();
    expect(screen.getByText('Failed')).toBeInTheDocument();
    expect(screen.getByText('Never tested')).toBeInTheDocument();
    expect(screen.getAllByText('3')).toHaveLength(2);
    expect(screen.getAllByText('Active').length).toBeGreaterThan(0);
  });

  it('the saved outcome of the test reads in the language, on both results; an old one keeps its sentence', async () => {
    const at = '2026-11-24T10:00:00Z';
    mGet.mockResolvedValue([
      { ...kc, lastTest: { ok: true, at, message: 'Discovery document read (https://idp.test)', reason: 'sso_test_discovery', params: { issuer: 'https://idp.test' } } },
      { ...bad, lastTest: { ok: false, at, message: 'Directory unreachable: ECONNREFUSED', error: 'sso_unreachable', reason: 'sso_directory_unreachable', params: { cause: 'ECONNREFUSED' } } },
      { ...ms, lastTest: { ok: false, at, message: 'unreachable: saved by an earlier version' } },
    ]);
    await i18n.changeLanguage('it');
    try {
      renderPage();
      await screen.findByText('Corp Keycloak');
      expect(screen.getByTitle('Documento di discovery letto (https://idp.test)')).toBeInTheDocument();
      expect(screen.getByTitle('Directory irraggiungibile: ECONNREFUSED')).toBeInTheDocument();
      expect(screen.getByTitle('unreachable: saved by an earlier version')).toBeInTheDocument();
    } finally { await i18n.changeLanguage('en'); }
  });

  it('row actions are visible labelled controls; add and edit lead to their own page (no row menu)', async () => {
    renderPage();
    await screen.findByText('Corp Keycloak');
    expect(screen.getByRole('link', { name: 'Edit Corp Keycloak' })).toHaveAttribute('href', '/dashboard/settings/access/kc');
    expect(screen.getAllByRole('link', { name: /Add sign-in system/ })[0]).toHaveAttribute('href', '/dashboard/settings/access/new');
    expect(screen.getByRole('button', { name: 'Turn off Corp Keycloak' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Turn on Entra' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete Corp Keycloak' })).toBeInTheDocument();
  });

  it('the name links to the system page and a click on the row opens it (as in Users)', async () => {
    render(<MemoryRouter initialEntries={['/dashboard/settings/access']}><Routes>
      <Route path="/dashboard/settings/access" element={<AccessPage />} />
      <Route path="/dashboard/settings/access/:id" element={<p>system page</p>} />
    </Routes></MemoryRouter>);
    expect(await screen.findByRole('link', { name: 'Corp Keycloak' })).toHaveAttribute('href', '/dashboard/settings/access/kc');
    await userEvent.click(screen.getAllByText('3')[0]!);
    expect(await screen.findByText('system page')).toBeInTheDocument();
  });

  it('empty list: explanation and the add button', async () => {
    mGet.mockResolvedValue([]);
    renderPage();
    expect(await screen.findByRole('heading', { name: 'No sign-in system yet' })).toBeInTheDocument();
    expect(screen.getByText(/Add one to let people sign in/)).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: /Add sign-in system/ }).length).toBeGreaterThan(1);
  });

  it('turn on/off and delete (with the count of accounts that get suspended)', async () => {
    mUpdate.mockResolvedValue({});
    mDelete.mockResolvedValue(undefined);
    renderPage();
    await screen.findByText('Corp Keycloak');
    await userEvent.click(screen.getByRole('button', { name: 'Turn on Entra' }));
    expect(mUpdate).toHaveBeenCalledWith('ms', { enabled: true });
    await userEvent.click(screen.getByRole('button', { name: 'Delete Corp Keycloak' }));
    expect(screen.getByText(/3 linked account\(s\) will be suspended/)).toBeInTheDocument();
    await userEvent.click(screen.getAllByRole('button', { name: 'Delete' }).pop()!);
    await waitFor(() => expect(mDelete).toHaveBeenCalledWith('kc'));
  });

  it('a refused change shows the reason', async () => {
    mUpdate.mockRejectedValue(new Error('No administrator can sign in through single sign-on yet'));
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Turn off Corp Keycloak' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('No administrator can sign in');
  });

  it('without settings:write: read only, view link, no write controls, local switch locked', async () => {
    setAuth(['settings:read']);
    renderPage();
    await screen.findByText('Corp Keycloak');
    expect(screen.getByText(/Read only/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View Corp Keycloak' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Delete/ })).toBeNull();
    expect(screen.getByRole('switch', { name: /Only single sign-on/ })).toBeDisabled();
  });

  it('without settings:read: says so and makes no request', async () => {
    setAuth([]);
    renderPage();
    expect(await screen.findByText(/do not have permission/)).toBeInTheDocument();
    expect(mGet).not.toHaveBeenCalled();
  });

  it('only SSO switch: blocked with the reason when the guards are not met', async () => {
    mLocal.mockResolvedValue({ localLogin: 'enabled', canDisable: false, reason: 'x', reasonField: 'accounts' });
    renderPage();
    const sw = await screen.findByRole('switch', { name: /Only single sign-on/ });
    expect(sw).toBeDisabled();
    expect(screen.getByText(/administrator .* must have signed in/)).toBeInTheDocument();
  });

  it('only SSO switch: warns before turning the password login off, then applies it', async () => {
    mSetLocal.mockResolvedValue({ localLogin: 'disabled', canDisable: true });
    renderPage();
    await userEvent.click(await screen.findByRole('switch', { name: /Only single sign-on/ }));
    expect(screen.getByText(/enable --recovery/)).toBeInTheDocument();
    expect(screen.getByText(/only through: Corp Keycloak/)).toBeInTheDocument();
    expect(mSetLocal).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Turn off password login' }));
    await waitFor(() => expect(mSetLocal).toHaveBeenCalledWith('disabled'));
    expect(await screen.findByText(/routerly auth local-login enable --recovery/)).toBeInTheDocument();
  });

  it('only SSO on: turning it off again needs no warning', async () => {
    mLocal.mockResolvedValue({ localLogin: 'disabled', canDisable: true });
    mSetLocal.mockResolvedValue({ localLogin: 'enabled', canDisable: true });
    renderPage();
    await userEvent.click(await screen.findByRole('switch', { name: /Only single sign-on/ }));
    await waitFor(() => expect(mSetLocal).toHaveBeenCalledWith('enabled'));
  });
});
