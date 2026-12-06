import React, { useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useLocation } from 'react-router-dom';
import { useAuth } from '../AuthContext';
import { checkSetupStatus, verify2fa, getSsoStatus, ssoExchange, ssoPasswordLogin, type ApiError } from '../api';
import { ssoTypeOf, type SsoPublicProvider } from '@routerly/shared';
import { Logo } from '../components/Logo';
import { SsoTypeIcon } from '../components/SsoTypeIcon';
import { DeviceSignIn } from '../components/DeviceSignIn';

export function LoginPage() {
  const query = new URLSearchParams(useLocation().search);
  // Approval of a command line sign-in (ROUT-827): also for who is already signed in, never a redirect away.
  return query.has('device') || query.has('sso_device') ? <DeviceSignIn /> : <SignIn />;
}

function SignIn() {
  const { t, i18n } = useTranslation();
  const { login, loginDirect, user } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const redirectTo = (() => {
    const to = new URLSearchParams(location.search).get('to');
    return to && to.startsWith('/dashboard/') && !to.startsWith('/dashboard/login') ? to : '/dashboard/overview';
  })();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState(() => {
    try {
      const notice = sessionStorage.getItem('lr_login_notice');
      if (notice) sessionStorage.removeItem('lr_login_notice');
      const sso = sessionStorage.getItem('lr_sso_notice');
      if (sso) sessionStorage.removeItem('lr_sso_notice');
      return notice ?? (sso ? t(`login.sso.errors.${sso}`) : '');
    } catch { return ''; }
  });
  const [loading, setLoading] = useState(false);
  const [checkingSetup, setCheckingSetup] = useState(true);
  const [ssoProviders, setSsoProviders] = useState<SsoPublicProvider[]>([]);
  const [onlySso, setOnlySso] = useState(false);

  const [username, setUsername] = useState('');

  const isDirectory = (p: SsoPublicProvider) => ssoTypeOf(p.type)?.protocol === 'ldap';
  /** `?via=<id>`: the user name and password form of a directory system, in place of the other options. */
  const via = ssoProviders.find(p => p.id === new URLSearchParams(location.search).get('via') && isDirectory(p));
  const loginPath = (id?: string) => `/dashboard/login?${new URLSearchParams({ ...(id ? { via: id } : {}), to: redirectTo })}`;
  function switchForm() { setError(''); setPassword(''); }

  // 2FA step state
  const [totpUserId, setTotpUserId] = useState<string | null>(null);
  const [totpCode, setTotpCode] = useState('');
  const [useBackupCode, setUseBackupCode] = useState(false);

  /** Known reasons are translated; anything else shows the service's own message after the generic title. */
  const ssoMessage = (code: string, detail: string | null) =>
    i18n.exists(`login.sso.errors.${code}`) ? t(`login.sso.errors.${code}`) : detail ? `${t('login.sso.failed')}: ${detail}` : t('login.sso.failed');

  useEffect(() => {
    if (user) { navigate(redirectTo, { replace: true }); return; }
    // Back from the identity provider: the service put a one-time ticket (or the reason it refused) on the address.
    const q = new URLSearchParams(location.search);
    const ticket = q.get('sso_ticket');
    if (q.get('sso_error')) setError(ssoMessage(q.get('sso_error')!, q.get('sso_message')));
    if (ticket) {
      ssoExchange(ticket)
        .then(r => { loginDirect(r.token, r.user, r.refreshToken); navigate(redirectTo, { replace: true }); })
        .catch(err => { setError(err instanceof Error ? err.message : t('login.sso.failed')); })
        .finally(() => setCheckingSetup(false));
      return;
    }
    getSsoStatus().then(s => { setSsoProviders(s.providers ?? []); setOnlySso(s.localLogin === 'disabled'); }).catch(() => { /* no SSO buttons */ });
    checkSetupStatus()
      .then(({ needsSetup }) => {
        if (needsSetup) navigate('/dashboard/setup', { replace: true });
      })
      .catch(() => { /* service unreachable, show login as fallback */ })
      .finally(() => setCheckingSetup(false));
     
  }, []);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      const result = await login(email, password);
      if (result?.requiresTotp) {
        setTotpUserId(result.userId);
      } else {
        navigate(redirectTo, { replace: true });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t('login.errors.loginFailed'));
    } finally {
      setLoading(false);
    }
  }

  async function handleDirectorySubmit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      const r = await ssoPasswordLogin(via!.id, username, password);
      loginDirect(r.token, r.user, r.refreshToken);
      navigate(redirectTo, { replace: true });
    } catch (err) {
      const e = err as ApiError;
      setError(e.code ? ssoMessage(e.code, e.message) : e.message);
    } finally {
      setLoading(false);
    }
  }

  async function handleTotpSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      const result = await verify2fa(
        totpUserId!,
        useBackupCode ? undefined : totpCode,
        useBackupCode ? totpCode : undefined,
      );
      loginDirect(result.token, result.user);
      navigate(redirectTo, { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : t('login.errors.totpFailed'));
    } finally {
      setLoading(false);
    }
  }

  if (checkingSetup) return <div className="loading-center"><div className="spinner" /></div>;

  if (totpUserId) {
    return (
      <div className="login-page">
        <div className="login-card">
          <div className="login-logo">
            <Logo size={52} />
            <h1>{t('login.totp.title')}</h1>
            <p>{useBackupCode ? t('login.totp.backupPrompt') : t('login.totp.appPrompt')}</p>
          </div>
          <form onSubmit={handleTotpSubmit}>
            {error && <div className="form-error">{error}</div>}
            <div className="form-group">
              <label className="form-label" htmlFor="totp-code">
                {useBackupCode ? t('login.totp.backupCodeLabel') : t('login.totp.authenticatorCodeLabel')}
              </label>
              <input
                id="totp-code"
                type="text"
                className="form-input"
                value={totpCode}
                onChange={e => setTotpCode(e.target.value.trim())}
                placeholder={useBackupCode ? 'XXXXXXXX' : '000000'}
                maxLength={useBackupCode ? 8 : 6}
                autoComplete="one-time-code"
                required
              />
            </div>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={loading}
              style={{ width: '100%', justifyContent: 'center', marginTop: 8 }}
            >
              {loading ? <span className="spinner" /> : t('login.totp.verify')}
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              style={{ width: '100%', justifyContent: 'center', marginTop: 8 }}
              onClick={() => { setUseBackupCode(b => !b); setTotpCode(''); setError(''); }}
            >
              {useBackupCode ? t('login.totp.useAuthenticatorInstead') : t('login.totp.useBackupInstead')}
            </button>
          </form>
        </div>
      </div>
    );
  }

  return (
    <div className="login-page">
      <div className="login-card">
        <div className="login-logo">
          <Logo size={52} />
          <h1>Routerly.ai</h1>
          <p>{t('app.tagline')}</p>
        </div>
        {error && <div className="form-error">{error}</div>}
        {via && (
          <form onSubmit={handleDirectorySubmit}>
            <h2 style={{ fontSize: '1rem', margin: '0 0 16px', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6 }}><SsoTypeIcon type={via.type} /> {via.label}</h2>
            <div className="form-group">
              <label className="form-label" htmlFor="sso-username">{t('login.sso.username')}</label>
              <input id="sso-username" className="form-input" value={username} onChange={e => setUsername(e.target.value)} autoComplete="username" autoCapitalize="none" autoFocus required />
            </div>
            <div className="form-group">
              <label className="form-label" htmlFor="sso-password">{t('login.passwordLabel')}</label>
              <input id="sso-password" type="password" className="form-input" value={password} onChange={e => setPassword(e.target.value)} autoComplete="current-password" required />
            </div>
            <button type="submit" className="btn btn-primary" disabled={loading} style={{ width: '100%', justifyContent: 'center', marginTop: 8 }}>
              {loading ? <span className="spinner" /> : t('login.signIn')}
            </button>
            <Link to={loginPath()} className="btn btn-ghost" style={{ width: '100%', justifyContent: 'center', marginTop: 8 }} onClick={switchForm}>
              {t('login.sso.otherOptions')}
            </Link>
          </form>
        )}
        {!via && onlySso && <div className="notice-info" role="note" style={{ marginBottom: 12 }}>{t('login.sso.onlySso')}</div>}
        {!via && !onlySso && (
          <form onSubmit={handleSubmit}>
            <div className="form-group">
              <label className="form-label" htmlFor="email">{t('login.emailLabel')}</label>
              <input
                id="email"
                type="email"
                className="form-input"
                value={email}
                onChange={e => setEmail(e.target.value)}
                placeholder="admin@example.com"
                required
              />
            </div>
            <div className="form-group">
              <label className="form-label" htmlFor="password">{t('login.passwordLabel')}</label>
              <input
                id="password"
                type="password"
                className="form-input"
                value={password}
                onChange={e => setPassword(e.target.value)}
                placeholder="••••••••"
                required
              />
            </div>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={loading}
              style={{ width: '100%', justifyContent: 'center', marginTop: 8 }}
            >
              {loading ? <span className="spinner" /> : t('login.signIn')}
            </button>
          </form>
        )}
        {!via && ssoProviders.length > 0 && (
          <>
            {!onlySso && <div className="login-divider" role="separator">{t('login.sso.or')}</div>}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {ssoProviders.map(p => isDirectory(p) ? (
                <Link key={p.id} to={loginPath(p.id)} className="btn btn-secondary" style={{ width: '100%', justifyContent: 'center' }} onClick={switchForm}>
                  <SsoTypeIcon type={p.type} /> {t('login.sso.signInWith', { name: p.label })}
                </Link>
              ) : (
                <a
                  key={p.id}
                  className="btn btn-secondary"
                  style={{ width: '100%', justifyContent: 'center' }}
                  href={`/api/auth/sso/start?provider=${encodeURIComponent(p.id)}&return=${encodeURIComponent(`/dashboard/login?to=${encodeURIComponent(redirectTo)}`)}`}
                >
                  <SsoTypeIcon type={p.type} /> {t('login.sso.signInWith', { name: p.label })}
                </a>
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
