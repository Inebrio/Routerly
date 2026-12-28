import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

vi.mock('../api', () => ({
  checkSetupStatus: vi.fn(),
  verify2fa: vi.fn(),
  getSsoStatus: vi.fn(),
  ssoExchange: vi.fn(),
  ssoPasswordLogin: vi.fn(),
  ssoDeviceLookup: vi.fn(),
}));

vi.mock('../AuthContext', () => ({ useAuth: vi.fn() }));

vi.mock('../components/Logo', () => ({ Logo: () => <span>Logo</span> }));

import { LoginPage } from './LoginPage';
import { checkSetupStatus, verify2fa, getSsoStatus, ssoExchange, ssoPasswordLogin, ssoDeviceLookup } from '../api';
import { useAuth } from '../AuthContext';
import { API_ERROR_MESSAGES } from '@routerly/shared';
import i18n from '../i18n';

const mockCheckSetup = vi.mocked(checkSetupStatus as () => Promise<unknown>);
const mockVerify2fa  = vi.mocked(verify2fa as (...a: unknown[]) => Promise<unknown>);
const mockUseAuth    = vi.mocked(useAuth);
const mockSsoStatus  = vi.mocked(getSsoStatus as () => Promise<unknown>);
const mockSsoExchange = vi.mocked(ssoExchange as (...a: unknown[]) => Promise<unknown>);

const loginFn       = vi.fn();
const loginDirectFn = vi.fn();
const navigateFn    = vi.fn();

vi.mock('react-router-dom', async (importActual) => {
  const actual = await importActual<typeof import('react-router-dom')>();
  return {
    ...actual,
    useNavigate: () => navigateFn,
  };
});

function renderLogin(search = '') {
  return render(
    <MemoryRouter initialEntries={[`/dashboard/login${search}`]}>
      <LoginPage />
    </MemoryRouter>
  );
}

beforeEach(() => {
  mockCheckSetup.mockResolvedValue({ needsSetup: false });
  mockSsoStatus.mockResolvedValue({ enabled: false, localLogin: 'enabled', providers: [] });
  mockUseAuth.mockReturnValue({
    user: null,
    isLoading: false,
    login: loginFn,
    loginDirect: loginDirectFn,
    logout: vi.fn(),
    updateUser: vi.fn(),
    can: vi.fn(),
  });
  loginFn.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.clearAllMocks();
  navigateFn.mockReset();
});

// ── Loading spinner while checking setup ───────────────────────────────────────

describe('LoginPage — loading state', () => {
  it('shows spinner while checkSetupStatus is pending', () => {
    mockCheckSetup.mockReturnValue(new Promise(() => {}));
    renderLogin();
    expect(document.querySelector('.spinner')).toBeTruthy();
  });

  it('shows login form after setup check resolves', async () => {
    renderLogin();
    await waitFor(() => expect(screen.queryByText('Sign in')).not.toBeNull());
  });
});

// ── Redirect when already logged in ───────────────────────────────────────────

describe('LoginPage — redirect when already logged in', () => {
  it('navigates to overview when user is already set', async () => {
    mockUseAuth.mockReturnValue({
      user: { id: 'u1', email: 'a@b.com', role: 'admin', totpEnabled: false },
      isLoading: false,
      login: loginFn,
      loginDirect: loginDirectFn,
      logout: vi.fn(),
      updateUser: vi.fn(),
      can: vi.fn(),
    });
    renderLogin();
    await waitFor(() => expect(navigateFn).toHaveBeenCalledWith('/dashboard/overview', { replace: true }));
  });

  it('navigates to `to` param when valid', async () => {
    mockUseAuth.mockReturnValue({
      user: { id: 'u1', email: 'a@b.com', role: 'admin', totpEnabled: false },
      isLoading: false,
      login: loginFn,
      loginDirect: loginDirectFn,
      logout: vi.fn(),
      updateUser: vi.fn(),
      can: vi.fn(),
    });
    renderLogin('?to=/dashboard/routers');
    await waitFor(() => expect(navigateFn).toHaveBeenCalledWith('/dashboard/routers', { replace: true }));
  });

  it('ignores invalid `to` param (not /dashboard/)', async () => {
    mockUseAuth.mockReturnValue({
      user: { id: 'u1', email: 'a@b.com', role: 'admin', totpEnabled: false },
      isLoading: false,
      login: loginFn,
      loginDirect: loginDirectFn,
      logout: vi.fn(),
      updateUser: vi.fn(),
      can: vi.fn(),
    });
    renderLogin('?to=https://evil.com');
    await waitFor(() => expect(navigateFn).toHaveBeenCalledWith('/dashboard/overview', { replace: true }));
  });

  it('ignores `to=/dashboard/login` (loop prevention)', async () => {
    mockUseAuth.mockReturnValue({
      user: { id: 'u1', email: 'a@b.com', role: 'admin', totpEnabled: false },
      isLoading: false,
      login: loginFn,
      loginDirect: loginDirectFn,
      logout: vi.fn(),
      updateUser: vi.fn(),
      can: vi.fn(),
    });
    renderLogin('?to=/dashboard/login');
    await waitFor(() => expect(navigateFn).toHaveBeenCalledWith('/dashboard/overview', { replace: true }));
  });
});

// ── Redirect to setup when needsSetup ─────────────────────────────────────────

describe('LoginPage — redirect to setup', () => {
  it('navigates to /dashboard/setup when needsSetup is true', async () => {
    mockCheckSetup.mockResolvedValue({ needsSetup: true });
    renderLogin();
    await waitFor(() => expect(navigateFn).toHaveBeenCalledWith('/dashboard/setup', { replace: true }));
  });

  it('shows login form when checkSetupStatus throws', async () => {
    mockCheckSetup.mockRejectedValue(new Error('network'));
    renderLogin();
    await waitFor(() => expect(screen.queryByText('Sign in')).not.toBeNull());
  });
});

// ── Form field interactions ────────────────────────────────────────────────────

describe('LoginPage — form fields', () => {
  it('email and password inputs are controllable', async () => {
    renderLogin();
    await waitFor(() => screen.getByLabelText('Email'));
    await userEvent.type(screen.getByLabelText('Email'), 'test@x.com');
    await userEvent.type(screen.getByLabelText('Password'), 'secret');
    expect((screen.getByLabelText('Email') as HTMLInputElement).value).toBe('test@x.com');
    expect((screen.getByLabelText('Password') as HTMLInputElement).value).toBe('secret');
  });
});

// ── Submit success ─────────────────────────────────────────────────────────────

describe('LoginPage — submit success', () => {
  it('navigates to overview on successful login', async () => {
    loginFn.mockResolvedValue(undefined);
    renderLogin();
    await waitFor(() => screen.getByLabelText('Email'));
    await userEvent.type(screen.getByLabelText('Email'), 'a@b.com');
    await userEvent.type(screen.getByLabelText('Password'), 'password');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(navigateFn).toHaveBeenCalledWith('/dashboard/overview', { replace: true }));
  });

  it('shows spinner while submitting', async () => {
    let resolve!: (v: void) => void;
    loginFn.mockReturnValue(new Promise<void>(r => { resolve = r; }));
    renderLogin();
    await waitFor(() => screen.getByLabelText('Email'));
    await userEvent.type(screen.getByLabelText('Email'), 'a@b.com');
    await userEvent.type(screen.getByLabelText('Password'), 'pw');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(document.querySelector('.spinner')).toBeTruthy());
    resolve();
  });
});

// ── Submit failure ─────────────────────────────────────────────────────────────

describe('LoginPage — submit failure', () => {
  it('shows error message when login throws Error', async () => {
    loginFn.mockRejectedValue(new Error('Invalid credentials'));
    renderLogin();
    await waitFor(() => screen.getByLabelText('Email'));
    await userEvent.type(screen.getByLabelText('Email'), 'a@b.com');
    await userEvent.type(screen.getByLabelText('Password'), 'wrong');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(screen.queryByText('Invalid credentials')).not.toBeNull());
  });

  it('shows generic error when login throws non-Error', async () => {
    loginFn.mockRejectedValue('oops');
    renderLogin();
    await waitFor(() => screen.getByLabelText('Email'));
    await userEvent.type(screen.getByLabelText('Email'), 'a@b.com');
    await userEvent.type(screen.getByLabelText('Password'), 'pw');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(screen.queryByText('Login failed')).not.toBeNull());
  });
});

// ── 2FA flow ───────────────────────────────────────────────────────────────────

describe('LoginPage — 2FA flow', () => {
  it('shows 2FA form when login returns requiresTotp', async () => {
    loginFn.mockResolvedValue({ requiresTotp: true, userId: 'u-totp' });
    renderLogin();
    await waitFor(() => screen.getByLabelText('Email'));
    await userEvent.type(screen.getByLabelText('Email'), 'a@b.com');
    await userEvent.type(screen.getByLabelText('Password'), 'pw');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(screen.queryByText('Two-factor authentication')).not.toBeNull());
    expect(screen.queryByLabelText('Authenticator code')).not.toBeNull();
  });

  it('verifies TOTP code and navigates on success', async () => {
    loginFn.mockResolvedValue({ requiresTotp: true, userId: 'u-totp' });
    mockVerify2fa.mockResolvedValue({ token: 'tok', user: { id: 'u-totp', email: 'a@b.com', role: 'admin' } });
    renderLogin();
    await waitFor(() => screen.getByLabelText('Email'));
    await userEvent.type(screen.getByLabelText('Email'), 'a@b.com');
    await userEvent.type(screen.getByLabelText('Password'), 'pw');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => screen.getByLabelText('Authenticator code'));
    await userEvent.type(screen.getByLabelText('Authenticator code'), '123456');
    await userEvent.click(screen.getByRole('button', { name: 'Verify' }));
    await waitFor(() => expect(loginDirectFn).toHaveBeenCalled());
    await waitFor(() => expect(navigateFn).toHaveBeenCalledWith('/dashboard/overview', { replace: true }));
  });

  it('shows 2FA error when verify2fa throws', async () => {
    loginFn.mockResolvedValue({ requiresTotp: true, userId: 'u-totp' });
    mockVerify2fa.mockRejectedValue(new Error('Invalid code'));
    renderLogin();
    await waitFor(() => screen.getByLabelText('Email'));
    await userEvent.type(screen.getByLabelText('Email'), 'a@b.com');
    await userEvent.type(screen.getByLabelText('Password'), 'pw');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => screen.getByLabelText('Authenticator code'));
    await userEvent.type(screen.getByLabelText('Authenticator code'), '000000');
    await userEvent.click(screen.getByRole('button', { name: 'Verify' }));
    await waitFor(() => expect(screen.queryByText('Invalid code')).not.toBeNull());
  });

  it('shows generic 2FA error when verify2fa throws non-Error', async () => {
    loginFn.mockResolvedValue({ requiresTotp: true, userId: 'u-totp' });
    mockVerify2fa.mockRejectedValue('oops');
    renderLogin();
    await waitFor(() => screen.getByLabelText('Email'));
    await userEvent.type(screen.getByLabelText('Email'), 'a@b.com');
    await userEvent.type(screen.getByLabelText('Password'), 'pw');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => screen.getByLabelText('Authenticator code'));
    await userEvent.type(screen.getByLabelText('Authenticator code'), '000000');
    await userEvent.click(screen.getByRole('button', { name: 'Verify' }));
    await waitFor(() => expect(screen.queryByText('2FA verification failed')).not.toBeNull());
  });

  it('switches to backup code mode', async () => {
    loginFn.mockResolvedValue({ requiresTotp: true, userId: 'u-totp' });
    renderLogin();
    await waitFor(() => screen.getByLabelText('Email'));
    await userEvent.type(screen.getByLabelText('Email'), 'a@b.com');
    await userEvent.type(screen.getByLabelText('Password'), 'pw');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => screen.getByRole('button', { name: 'Use a backup code instead' }));
    await userEvent.click(screen.getByRole('button', { name: 'Use a backup code instead' }));
    await waitFor(() => expect(screen.queryByText('Backup code')).not.toBeNull());
    expect(screen.queryByRole('button', { name: 'Use authenticator app instead' })).not.toBeNull();
  });

  it('backup code mode sends backup param to verify2fa', async () => {
    loginFn.mockResolvedValue({ requiresTotp: true, userId: 'u-totp' });
    mockVerify2fa.mockResolvedValue({ token: 'tok', user: { id: 'u-totp', email: 'a@b.com', role: 'admin' } });
    renderLogin();
    await waitFor(() => screen.getByLabelText('Email'));
    await userEvent.type(screen.getByLabelText('Email'), 'a@b.com');
    await userEvent.type(screen.getByLabelText('Password'), 'pw');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => screen.getByRole('button', { name: 'Use a backup code instead' }));
    await userEvent.click(screen.getByRole('button', { name: 'Use a backup code instead' }));
    await waitFor(() => screen.getByLabelText('Backup code'));
    await userEvent.type(screen.getByLabelText('Backup code'), 'ABCDEFGH');
    await userEvent.click(screen.getByRole('button', { name: 'Verify' }));
    await waitFor(() => expect(mockVerify2fa).toHaveBeenCalledWith('u-totp', undefined, 'ABCDEFGH'));
  });

  it('switching back to authenticator from backup clears code and error', async () => {
    loginFn.mockResolvedValue({ requiresTotp: true, userId: 'u-totp' });
    renderLogin();
    await waitFor(() => screen.getByLabelText('Email'));
    await userEvent.type(screen.getByLabelText('Email'), 'a@b.com');
    await userEvent.type(screen.getByLabelText('Password'), 'pw');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => screen.getByRole('button', { name: 'Use a backup code instead' }));
    await userEvent.click(screen.getByRole('button', { name: 'Use a backup code instead' }));
    await waitFor(() => screen.getByRole('button', { name: 'Use authenticator app instead' }));
    await userEvent.click(screen.getByRole('button', { name: 'Use authenticator app instead' }));
    await waitFor(() => expect(screen.queryByLabelText('Authenticator code')).not.toBeNull());
  });

  it('shows why the session bounced when a 423 notice is pending (ROUT-553)', async () => {
    sessionStorage.setItem('lr_login_notice', 'Unsafe permissions on secrets file(s): secret');
    renderLogin();
    await waitFor(() => expect(screen.getByText('Unsafe permissions on secrets file(s): secret')).toBeTruthy());
    expect(sessionStorage.getItem('lr_login_notice')).toBeNull();
  });
});

describe('single sign-on (ROUT-626)', () => {
  it('one button per active system, named by the administrator, pointing to the service start address with the provider', async () => {
    mockSsoStatus.mockResolvedValue({ enabled: true, localLogin: 'enabled', providers: [{ id: 'kc', label: 'Corp Keycloak', type: 'keycloak' }, { id: 'ms', label: 'Microsoft', type: 'microsoft' }] });
    renderLogin('?to=/dashboard/models');
    const kc = await screen.findByRole('link', { name: /sign in with corp keycloak/i });
    expect(screen.getByRole('link', { name: /sign in with microsoft/i })).toBeTruthy();
    const href = kc.getAttribute('href')!;
    expect(href.startsWith('/api/auth/sso/start?provider=kc&return=')).toBe(true);
    expect(decodeURIComponent(href.split('return=')[1]!)).toBe('/dashboard/login?to=%2Fdashboard%2Fmodels');
    expect(screen.getByLabelText(/email/i)).toBeTruthy();
  });

  it('no SSO button when no system is active', async () => {
    renderLogin();
    await screen.findByLabelText(/email/i);
    expect(screen.queryByRole('link', { name: /sign in with/i })).toBeNull();
  });

  it('only SSO: no email and password form, a line says why, the buttons stay', async () => {
    mockSsoStatus.mockResolvedValue({ enabled: true, localLogin: 'disabled', providers: [{ id: 'kc', label: 'Corp', type: 'keycloak' }] });
    renderLogin();
    expect(await screen.findByText(/password login is turned off/i)).toBeTruthy();
    expect(screen.queryByLabelText(/email/i)).toBeNull();
    expect(screen.queryByLabelText(/password/i)).toBeNull();
    expect(screen.getByRole('link', { name: /sign in with corp/i })).toBeTruthy();
  });

  it('exchanges the ticket for a session, keeps the refresh token and goes to the page', async () => {
    mockSsoExchange.mockResolvedValue({ token: 't', refreshToken: 'r', user: { id: 'u', email: 'a@x', role: 'viewer', permissions: [] } });
    renderLogin('?to=/dashboard/models&sso_ticket=TICKET');
    await waitFor(() => expect(loginDirectFn).toHaveBeenCalledWith('t', expect.objectContaining({ email: 'a@x' }), 'r'));
    expect(mockSsoExchange).toHaveBeenCalledWith('TICKET');
    expect(navigateFn).toHaveBeenCalledWith('/dashboard/models', { replace: true });
  });

  it('shows the translated reason when the service refused the login', async () => {
    renderLogin(`?sso_error=sso_no_group&sso_message=${encodeURIComponent(API_ERROR_MESSAGES.sso_no_group)}`);
    expect(await screen.findByText(/groups are not mapped to any role/)).toBeTruthy();
  });

  it('identity provider down: the true sentence of the service, login form still usable', async () => {
    renderLogin('?sso_error=sso_unreachable&sso_message=Identity%20provider%20unreachable%20(idp%3A8080)%3A%20ECONNREFUSED');
    expect(await screen.findByText('Single sign-on failed: Identity provider unreachable (idp:8080): ECONNREFUSED')).toBeTruthy();
    expect(screen.getByLabelText(/email/i)).toBeTruthy();
  });

  it('an unknown reason keeps the service message after the generic title', async () => {
    renderLogin('?sso_error=sso_weird&sso_message=id_token%20signature%20is%20not%20valid');
    expect(await screen.findByText('Single sign-on failed: id_token signature is not valid')).toBeTruthy();
  });

  it.each<[string, string, string]>([
    ['email in use, the catalog sentence', `sso_error=sso_email_in_use&sso_message=${encodeURIComponent(API_ERROR_MESSAGES.sso_email_in_use)}`,
      'Esiste già un account con questa email e non è collegato a questo sistema di accesso'],
    ['no sentence at all', 'sso_error=sso_disabled', 'Il single sign-on non è attivo.'],
    ['values from sso_params', `sso_error=sso_role_missing&sso_message=x&sso_params=${encodeURIComponent('{"role":"dev"}')}`, 'Il ruolo associato «dev» non esiste'],
    ['broken sso_params', 'sso_error=sso_role_missing&sso_message=x&sso_params=%7B', 'Single sign-on non riuscito: x'],
    ['a sentence that says more than the code', 'sso_error=sso_failed&sso_message=The%20identity%20provider%20refused%20the%20login',
      'Single sign-on non riuscito: The identity provider refused the login'],
    ['an unknown code', 'sso_error=toString&sso_message=x', 'Single sign-on non riuscito: x'],
  ])('redirect in Italian: %s', async (_name, query, shown) => {
    await i18n.changeLanguage('it');
    try {
      renderLogin(`?${query}`);
      expect(await screen.findByText(shown)).toBeTruthy();
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it.each([
    ['sso_reauth_required', /single sign-on session expired/i],
    ['account_suspended', /account is suspended/i],
  ])('says why the session was dropped (%s)', async (code, msg) => {
    sessionStorage.setItem('lr_sso_notice', code);
    renderLogin();
    expect(await screen.findByText(msg)).toBeTruthy();
    expect(sessionStorage.getItem('lr_sso_notice')).toBeNull();
  });
});

describe('LoginPage: directory (LDAP) sign-in (ROUT-825)', () => {
  const providers = [{ id: 'dir', label: 'Corp directory', type: 'ldap' }, { id: 'kc', label: 'Corp SSO', type: 'keycloak' }];
  beforeEach(() => { mockSsoStatus.mockResolvedValue({ enabled: true, localLogin: 'enabled', providers }); vi.mocked(ssoPasswordLogin).mockReset(); loginDirectFn.mockReset(); });

  it('its button opens a user name form in place of the other options, and signs in', async () => {
    vi.mocked(ssoPasswordLogin).mockResolvedValue({ token: 't', refreshToken: 'r', user: { id: 'u', email: 'a@x', role: 'viewer', permissions: [] } });
    renderLogin();
    await userEvent.click(await screen.findByRole('link', { name: /Sign in with Corp directory/ }));
    expect(screen.queryByLabelText('Email')).toBeNull();
    expect(screen.queryByRole('link', { name: /Corp SSO/ })).toBeNull();
    await userEvent.type(screen.getByLabelText('User name'), 'ann');
    await userEvent.type(screen.getByLabelText('Password'), 'pw');
    await userEvent.click(screen.getByRole('button', { name: /Sign in/ }));
    await waitFor(() => expect(loginDirectFn).toHaveBeenCalledWith('t', expect.anything(), 'r'));
    expect(ssoPasswordLogin).toHaveBeenCalledWith('dir', 'ann', 'pw');
  });

  it('shows the translated refusal, and goes back to the other options', async () => {
    vi.mocked(ssoPasswordLogin).mockRejectedValue(Object.assign(new Error('Wrong user name or password.'), { code: 'sso_invalid_credentials', body: { error: 'sso_invalid_credentials', message: 'Wrong user name or password.', params: {} } }));
    renderLogin('?via=dir');
    await userEvent.type(await screen.findByLabelText('User name'), 'ann');
    await userEvent.type(screen.getByLabelText('Password'), 'no');
    await userEvent.click(screen.getByRole('button', { name: /Sign in/ }));
    expect(await screen.findByText('Wrong user name or password.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('link', { name: 'Other sign-in options' }));
    expect(screen.getByLabelText('Email')).toBeInTheDocument();
    expect(screen.queryByText('Wrong user name or password.')).toBeNull();
  });

  it('an unknown or non-directory ?via= shows the normal view', async () => {
    renderLogin('?via=kc');
    expect(await screen.findByLabelText('Email')).toBeInTheDocument();
    expect(screen.queryByLabelText('User name')).toBeNull();
  });
});

// ── approval of a command line sign-in (ROUT-827) ──────────────────────────────

describe('LoginPage — command line sign-in (?device)', () => {
  const lookup = vi.mocked(ssoDeviceLookup as (code: string) => Promise<unknown>);
  const origin = { providerId: 'kc', providerLabel: 'Corp Keycloak', requestedAt: '2026-11-29T10:00:00Z', requestIp: '10.0.0.7', client: { version: '0.6.1', host: 'ci-box' } };
  const signedIn = () => mockUseAuth.mockReturnValue({ user: { id: 'u1', email: 'a@b.com', role: 'admin' }, isLoading: false, login: loginFn, loginDirect: loginDirectFn, logout: vi.fn(), updateUser: vi.fn(), can: vi.fn() } as never);
  const systems = (deviceLogin: boolean) => mockSsoStatus.mockResolvedValue({ enabled: true, localLogin: 'enabled', providers: [{ id: 'kc', label: 'Corp Keycloak', type: 'keycloak', deviceLogin }] });
  const typeCode = async (code = 'bcdf-ghjk') => {
    await userEvent.type(screen.getByLabelText('Code from the terminal'), code);
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
  };

  it('shows only the code field, then the origin and one sign-in button bound to the code', async () => {
    systems(true);
    lookup.mockResolvedValue(origin);
    renderLogin('?device');
    expect(screen.queryByLabelText('Password')).toBeNull();
    expect(screen.queryByRole('link', { name: /Sign in with/ })).toBeNull();
    await typeCode();
    expect(lookup).toHaveBeenCalledWith('BCDF-GHJK');
    expect(await screen.findByText('10.0.0.7')).toBeTruthy();
    for (const text of ['ci-box', '0.6.1', 'Computer (declared by the client)']) expect(screen.getByText(text, { exact: false })).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toMatch(/your own terminal/);
    const links = screen.getAllByRole('link');
    expect(links).toHaveLength(1);
    expect(links[0]!.getAttribute('href')).toBe('/api/auth/sso/start?device=BCDF-GHJK');
    await userEvent.click(screen.getByRole('button', { name: 'Use another code' }));
    expect((screen.getByLabelText('Code from the terminal') as HTMLInputElement).value).toBe('');
  });

  it('who is already signed in stays here and can go back to the dashboard', async () => {
    systems(true);
    signedIn();
    renderLogin('?device');
    expect(await screen.findByRole('link', { name: 'Back to dashboard' })).toBeTruthy();
    expect(screen.getByLabelText('Code from the terminal')).toBeTruthy();
    expect(navigateFn).not.toHaveBeenCalled();
  });

  it.each([
    ['sso_device_expired', API_ERROR_MESSAGES.sso_device_expired, /unknown, expired or already used/],
    [undefined, 'Cannot reach the service', /Cannot reach the service/],
  ])('lookup refused (%s): shows the sentence worded by request() and keeps the field', async (code, message, shown) => {
    systems(true);
    lookup.mockRejectedValue(Object.assign(new Error(message), { code }));
    renderLogin('?device');
    await typeCode();
    expect((await screen.findByRole('alert')).textContent).toMatch(shown);
    expect(screen.getByLabelText('Code from the terminal')).toBeTruthy();
  });

  it('while checking, the button is disabled', async () => {
    systems(true);
    lookup.mockReturnValue(new Promise(() => {}));
    renderLogin('?device');
    await typeCode();
    expect((screen.getByRole('button', { name: /Checking/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('switched off or no single sign-on: a note instead of the form', async () => {
    systems(false);
    const { unmount } = renderLogin('?device');
    expect((await screen.findByRole('note')).textContent).toMatch(/turned off for this sign-in system/);
    expect(screen.queryByLabelText('Code from the terminal')).toBeNull();
    unmount();
    mockSsoStatus.mockResolvedValue({ enabled: false, localLogin: 'enabled', providers: [] });
    renderLogin('?device');
    expect((await screen.findByRole('note')).textContent).toMatch(/Single sign-on is not enabled/);
  });

  it.each([
    ['sso_device_login_off', [{ id: 'kc', label: 'Corp Keycloak', type: 'keycloak', deviceLogin: false }], /turned off for this sign-in system/],
    ['sso_disabled', [], /Single sign-on is not enabled/],
  ])('refused with %s while it still applies: the reason shows once', async (reason, providers, shown) => {
    mockSsoStatus.mockResolvedValue({ enabled: providers.length > 0, localLogin: 'enabled', providers });
    renderLogin(`?device=&sso_error=${reason}`);
    expect((await screen.findByRole('note')).textContent).toMatch(shown);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getAllByText(shown)).toHaveLength(1);
  });

  it('back from the identity provider: approved', async () => {
    systems(true);
    signedIn();
    renderLogin('?device=&sso_device=approved');
    expect(await screen.findByRole('heading', { name: 'Command line authorised' })).toBeTruthy();
    expect(screen.getByText('Go back to the terminal.')).toBeTruthy();
    expect(screen.queryByLabelText('Code from the terminal')).toBeNull();
    expect(navigateFn).not.toHaveBeenCalled();
  });

  it('back from the identity provider: refused, with the reason', async () => {
    systems(true);
    renderLogin(`?device=&sso_error=sso_no_group&sso_message=${encodeURIComponent(API_ERROR_MESSAGES.sso_no_group)}`);
    expect((await screen.findByRole('alert')).textContent).toMatch(/not mapped to any role/);
    expect(ssoExchange).not.toHaveBeenCalled();
  });
});
