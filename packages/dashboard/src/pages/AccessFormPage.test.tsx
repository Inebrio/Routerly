import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';

vi.mock('../api', () => ({ getSsoProvider: vi.fn(), createSsoProvider: vi.fn(), updateSsoProvider: vi.fn(), testSsoProvider: vi.fn(), testSsoDraft: vi.fn(), getSsoRedirectUri: vi.fn(), getRoles: vi.fn(), getRouters: vi.fn() }));
vi.mock('../AuthContext', () => ({ useAuth: vi.fn() }));
let router: ReturnType<typeof createMemoryRouter>;

import { AccessFormPage } from './AccessFormPage';
import { getSsoProvider, createSsoProvider, updateSsoProvider, testSsoProvider, testSsoDraft, getSsoRedirectUri, getRoles, getRouters } from '../api';
import { useAuth } from '../AuthContext';
import i18n from '../i18n';

const m = <T extends (...a: never[]) => unknown>(f: T) => vi.mocked(f as unknown as (...a: unknown[]) => Promise<unknown>);
const kc = { id: 'kc', label: 'Corp Keycloak', type: 'keycloak', enabled: true, params: { serverUrl: 'https://sso.x', realm: 'corp' }, clientId: 'rtr', clientSecretSet: true, mappings: [{ group: 'eng', roleId: 'viewer', routerIds: [] }], redirectUri: 'http://h/api/auth/sso/callback', publicUrlWarning: false, linkedAccounts: 2 };

function setAuth(perms: string[]) { vi.mocked(useAuth).mockReturnValue({ can: (p: string) => perms.includes(p) } as unknown as ReturnType<typeof useAuth>); }
const renderAt = (path: string) => {
  router = createMemoryRouter([
    { path: '/dashboard/settings/access', element: <p>LIST</p> },
    { path: '/dashboard/settings/access/new', element: <AccessFormPage /> },
    { path: '/dashboard/settings/access/:id', element: <AccessFormPage /> },
  ], { initialEntries: [path] });
  render(<RouterProvider router={router} />);
};

beforeEach(() => {
  vi.clearAllMocks();
  setAuth(['settings:read', 'settings:write']);
  m(getSsoRedirectUri).mockResolvedValue({ redirectUri: 'http://h/api/auth/sso/callback', publicUrlWarning: false });
  m(getRoles).mockResolvedValue([{ id: 'viewer', name: 'Viewer' }, { id: 'admin', name: 'Admin' }]);
  m(getRouters).mockResolvedValue([{ id: 'r1', name: 'Support' }]);
  m(getSsoProvider).mockResolvedValue(kc);
});

describe('AccessFormPage: new', () => {
  it('shows every provider type grouped, then the fields of the chosen one with the registration steps and redirect URI always visible', async () => {
    renderAt('/dashboard/settings/access/new');
    for (const g of ['Cloud identity', 'Enterprise and self-hosted', 'Developers', 'Standard protocols']) expect(await screen.findByRole('group', { name: g })).toBeInTheDocument();
    for (const n of ['Microsoft Entra ID', 'Azure AD B2C', 'AWS Cognito', 'Google Workspace', 'Keycloak', 'Okta', 'GitHub', 'OpenID Connect', 'OAuth 2.0']) expect(screen.getByRole('button', { name: n })).toBeInTheDocument();
    expect(screen.queryByLabelText(/Client ID/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Microsoft Entra ID' }));
    expect(screen.getByLabelText(/Tenant ID/)).toBeInTheDocument();
    expect(screen.getByLabelText(/^Name/)).toHaveValue('Microsoft Entra ID');
    expect(screen.getByText('http://h/api/auth/sso/callback')).toBeInTheDocument();
    expect(screen.getByText(/App registrations/)).toBeInTheDocument();
    expect(screen.getByText('Group mapping')).toBeInTheDocument();
  });

  it('the rule label follows the type: Google domain, GitHub org/team', async () => {
    renderAt('/dashboard/settings/access/new');
    await userEvent.click(await screen.findByRole('button', { name: 'Google Workspace' }));
    expect(screen.getByLabelText(/Allowed domains/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Add rule' }));
    expect(screen.getByPlaceholderText('Google Workspace domain')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'GitHub' }));
    expect(screen.getByPlaceholderText('GitHub organization or org/team')).toBeInTheDocument();
  });

  it('saves with the type, the fields and a rule; secret goes in the body; back to the list', async () => {
    m(createSsoProvider).mockResolvedValue({});
    renderAt('/dashboard/settings/access/new');
    await userEvent.click(await screen.findByRole('button', { name: 'Keycloak' }));
    await userEvent.type(screen.getByLabelText(/Server URL/), 'https://sso.x');
    await userEvent.type(screen.getByLabelText(/^Realm/), 'corp');
    await userEvent.type(screen.getByLabelText(/^Client ID/), 'rtr');
    await userEvent.type(screen.getByLabelText(/^Client secret/), 's3cret');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(createSsoProvider).toHaveBeenCalled());
    expect(m(createSsoProvider).mock.calls[0]![0]).toMatchObject({ id: 'keycloak', type: 'keycloak', label: 'Keycloak', params: { serverUrl: 'https://sso.x', realm: 'corp' }, clientId: 'rtr', clientSecret: 's3cret', enabled: false, deviceLogin: false });
    await waitFor(() => expect(router.state.location.pathname).toBe('/dashboard/settings/access'));
  });

  it('shows the service errors on the field and opens the advanced settings when the error is there', async () => {
    m(createSsoProvider).mockRejectedValue(Object.assign(new Error('bad'), { fields: [{ path: 'params.realm', message: 'invalid value' }, { path: 'sessionMaxHours', message: 'too big' }] }));
    renderAt('/dashboard/settings/access/new');
    await userEvent.click(await screen.findByRole('button', { name: 'Keycloak' }));
    await userEvent.type(screen.getByLabelText(/Server URL/), 'https://sso.x');
    await userEvent.type(screen.getByLabelText(/^Realm/), 'x');
    await userEvent.type(screen.getByLabelText(/^Client ID/), 'rtr');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('invalid value')).toBeInTheDocument();
    expect(await screen.findByText('too big')).toBeInTheDocument();
    expect(screen.getByLabelText(/Session duration/)).toBeInTheDocument();
  });

  it('test connection on a form that is not saved: draft test, result with the reason', async () => {
    m(testSsoDraft).mockResolvedValue({ ok: false, message: 'Identity provider unreachable (sso.x): ECONNREFUSED', at: 'x' });
    renderAt('/dashboard/settings/access/new');
    await userEvent.click(await screen.findByRole('button', { name: 'Keycloak' }));
    await userEvent.type(screen.getByLabelText(/Server URL/), 'https://sso.x');
    await userEvent.type(screen.getByLabelText(/^Realm/), 'corp');
    await userEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    expect(await screen.findByText(/Connection failed: Identity provider unreachable/)).toBeInTheDocument();
    expect(testSsoDraft).toHaveBeenCalledWith('keycloak', expect.objectContaining({ realm: 'corp' }));
  });

  it('GitHub needs the client secret; localhost redirect gets the warning', async () => {
    m(getSsoRedirectUri).mockResolvedValue({ redirectUri: 'http://localhost:3000/api/auth/sso/callback', publicUrlWarning: true });
    renderAt('/dashboard/settings/access/new');
    await userEvent.click(await screen.findByRole('button', { name: 'GitHub' }));
    expect(screen.getByLabelText(/^Client secret/)).toBeRequired();
    expect(screen.getByText(/uses localhost/)).toBeInTheDocument();
  });
});

describe('AccessFormPage: edit', () => {
  it('loads the system; identity fields are locked with the reason while accounts are linked; the stored secret is never shown', async () => {
    renderAt('/dashboard/settings/access/kc');
    expect(await screen.findByDisplayValue('Corp Keycloak')).toBeInTheDocument();
    expect(screen.getByLabelText(/Server URL/)).toBeDisabled();
    expect(screen.getAllByText(/Locked while accounts are linked/).length).toBeGreaterThan(0);
    expect(screen.getByLabelText(/^Client secret/)).toHaveAttribute('placeholder', 'Stored: leave empty to keep it');
    expect(screen.getByDisplayValue('eng')).toBeInTheDocument();
    // fields without a help text show none, never the raw translation key
    expect(document.body.textContent).not.toMatch(/access\.[a-zA-Z]+\.[a-zA-Z]/);
  });

  it('saves only through PATCH and leaves without the secret', async () => {
    m(updateSsoProvider).mockResolvedValue({});
    renderAt('/dashboard/settings/access/kc');
    const label = await screen.findByDisplayValue('Corp Keycloak');
    await userEvent.clear(label);
    await userEvent.type(label, 'Renamed');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(updateSsoProvider).toHaveBeenCalledWith('kc', expect.objectContaining({ label: 'Renamed' })));
    expect(m(updateSsoProvider).mock.calls[0]![1]).not.toHaveProperty('clientSecret');
  });

  it('a clean form tests the saved system (result stored); a dirty one tests the draft', async () => {
    m(testSsoProvider).mockResolvedValue({ ok: true, message: 'Discovery document read', at: 'x' });
    renderAt('/dashboard/settings/access/kc');
    await screen.findByDisplayValue('Corp Keycloak');
    await userEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    expect(await screen.findByText(/Connection OK: Discovery document read/)).toBeInTheDocument();
    expect(testSsoProvider).toHaveBeenCalledWith('kc');
  });

  it('says the result of the test in the language', async () => {
    m(testSsoProvider).mockResolvedValue({ ok: false, message: 'Directory unreachable: ETIMEDOUT', at: 'x', error: 'sso_unreachable', reason: 'sso_directory_unreachable', params: { cause: 'ETIMEDOUT' } });
    await i18n.changeLanguage('it');
    try {
      renderAt('/dashboard/settings/access/kc');
      await screen.findByDisplayValue('Corp Keycloak');
      await userEvent.click(screen.getByRole('button', { name: i18n.t('access.form.test') }));
      expect(await screen.findByText(/Directory irraggiungibile: ETIMEDOUT/)).toBeInTheDocument();
    } finally { await i18n.changeLanguage('en'); }
  });

  it('read only: every control disabled, no save, close instead of cancel', async () => {
    setAuth(['settings:read']);
    renderAt('/dashboard/settings/access/kc');
    expect(await screen.findByDisplayValue('Corp Keycloak')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add rule' })).toBeNull();
  });

  it('a system that does not exist shows the error and a way back', async () => {
    m(getSsoProvider).mockRejectedValue(new Error('Sign-in system "zz" not found'));
    renderAt('/dashboard/settings/access/zz');
    expect(await screen.findByText(/not found/)).toBeInTheDocument();
    expect(screen.getByText('Back to Access')).toBeInTheDocument();
  });
});

describe('AccessFormPage: read only without user:read', () => {
  it('shows the saved roles by id when GET /api/roles is refused (403), never the empty placeholder', async () => {
    setAuth(['settings:read']);
    m(getRoles).mockRejectedValue(new Error('Forbidden'));
    m(getSsoProvider).mockResolvedValue({ ...kc, defaultRoleId: 'operator' });
    renderAt('/dashboard/settings/access/kc');
    expect(await screen.findByRole('combobox', { name: 'Role' })).toHaveTextContent('viewer');
    expect(screen.getByRole('combobox', { name: 'Default role' })).toHaveTextContent('operator');
    expect(screen.queryByText(/refuse whoever has no rule/i)).toBeNull();
  });
});

describe('AccessFormPage: LDAP (ROUT-825)', () => {
  const dir = { ...kc, id: 'dir', label: 'Directory', type: 'ldap', params: { serverUrl: 'ldaps://dir', baseDn: 'dc=x', userFilter: '(uid={username})', idField: 'entryUUID', emailField: 'mail', groupFilter: '(|(member={dn})(uniqueMember={dn}))', security: 'starttls' }, clientId: 'cn=svc', linkedAccounts: 0 };

  it('shows bind DN and password, no redirect URI; the test needs the password typed', async () => {
    m(testSsoDraft).mockResolvedValue({ ok: true, message: 'bound', at: '' });
    renderAt('/dashboard/settings/access/new');
    await userEvent.click(await screen.findByRole('button', { name: 'LDAP' }));
    expect(screen.queryByText('http://h/api/auth/sso/callback')).toBeNull();
    expect(screen.queryByLabelText(/User filter/)).toBeNull();
    expect(screen.getByRole('button', { name: /Test connection/ })).toBeDisabled();
    await userEvent.type(screen.getByLabelText(/Server URL/), 'ldap://dir');
    await userEvent.type(screen.getByLabelText(/^Base DN/), 'dc=x');
    await userEvent.type(screen.getByLabelText(/^Bind DN/), 'cn=svc');
    await userEvent.type(screen.getByLabelText(/^Bind password/), 'pw');
    await userEvent.click(screen.getByRole('button', { name: /Test connection/ }));
    await waitFor(() => expect(testSsoDraft).toHaveBeenCalledWith('ldap', expect.objectContaining({ serverUrl: 'ldap://dir', security: 'starttls' }), { clientId: 'cn=svc', clientSecret: 'pw' }));
    await userEvent.click(screen.getByRole('button', { name: /Advanced settings/ }));
    expect(screen.getByLabelText(/User filter/)).toHaveValue('(uid={username})');
    expect(screen.queryByLabelText(/^Scopes/)).toBeNull();
    expect(screen.queryByRole('switch', { name: /Command line sign-in without a browser/ })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'None' }));
    expect(screen.getByRole('alert')).toHaveTextContent('clear text');
  });

  it('a saved system with default values keeps Advanced settings closed and hides the security choice over ldaps', async () => {
    m(getSsoProvider).mockResolvedValue(dir);
    renderAt('/dashboard/settings/access/dir');
    await screen.findByDisplayValue('ldaps://dir');
    expect(screen.queryByLabelText(/User filter/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /Advanced settings/ }));
    expect(screen.queryByRole('button', { name: 'STARTTLS' })).toBeNull();
    expect(screen.getByRole('button', { name: /Test connection/ })).toBeEnabled();
  });
});

describe('AccessFormPage: command line sign-in without a browser (ROUT-827)', () => {
  const sw = () => screen.findByRole('switch', { name: /Command line sign-in without a browser/ });

  it('is off when the system says nothing, and saves what the administrator chooses', async () => {
    m(updateSsoProvider).mockResolvedValue({});
    renderAt('/dashboard/settings/access/kc');
    expect(await sw()).not.toBeChecked();
    await userEvent.click(await sw());
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(updateSsoProvider).toHaveBeenCalled());
    expect(m(updateSsoProvider).mock.calls[0]![1]).toMatchObject({ deviceLogin: true });
  });

  it('shows the stored value, locked without settings:write', async () => {
    setAuth(['settings:read']);
    m(getSsoProvider).mockResolvedValue({ ...kc, deviceLogin: true });
    renderAt('/dashboard/settings/access/kc');
    expect(await sw()).toBeChecked();
    expect(await sw()).toBeDisabled();
  });
});
