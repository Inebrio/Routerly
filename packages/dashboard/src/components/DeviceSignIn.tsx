import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation } from 'react-router-dom';
import type { SsoDeviceRequest, SsoPublicProvider } from '@routerly/shared';
import { getSsoStatus, ssoDeviceLookup, type ApiError } from '../api';
import { useAuth } from '../AuthContext';
import { Facts } from './Facts';
import { FormField } from './FormField';
import { Logo } from './Logo';
import { SsoTypeIcon } from './SsoTypeIcon';

const WIDE = { width: '100%', justifyContent: 'center', marginTop: 8 } as const;

/**
 * `/dashboard/login?device` (ROUT-827): approve a command line sign-in. The person types the code (never taken from
 * the address: a pre-filled link would be a phishing link), checks where it comes from, then signs in with the
 * system bound to the code. The dashboard session of this browser does not change.
 */
export function DeviceSignIn() {
  const { t, i18n } = useTranslation();
  const { user } = useAuth();
  const query = new URLSearchParams(useLocation().search);
  const approved = query.get('sso_device') === 'approved';
  const refused = query.get('sso_error');
  const [systems, setSystems] = useState<SsoPublicProvider[] | null>(null);
  const [code, setCode] = useState('');
  const [request, setRequest] = useState<SsoDeviceRequest | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState(() => {
    if (!refused) return '';
    if (i18n.exists(`login.sso.errors.${refused}`)) return t(`login.sso.errors.${refused}`);
    const detail = query.get('sso_message');
    return detail ? `${t('login.sso.failed')}: ${detail}` : t('login.sso.failed');
  });

  useEffect(() => {
    // Without the list the code form stays: the lookup reports the real problem.
    getSsoStatus().then(s => setSystems(s.providers ?? [])).catch(() => { /* see above */ });
  }, []);

  async function lookup(e: FormEvent) {
    e.preventDefault();
    setError('');
    setChecking(true);
    try {
      setRequest(await ssoDeviceLookup(code));
    } catch (err) {
      const { code: reason, message } = err as ApiError;
      setError(reason && i18n.exists(`login.sso.errors.${reason}`) ? t(`login.sso.errors.${reason}`) : message);
    } finally {
      setChecking(false);
    }
  }

  const blocked = systems?.length === 0 ? t('login.sso.errors.sso_disabled') : systems && !systems.some(s => s.deviceLogin) ? t('login.sso.errors.sso_device_login_off') : '';
  const ltr = (v: string) => <bdi dir="ltr">{v || '—'}</bdi>;

  return (
    <div className="login-page">
      <div className="login-card">
        <div className="login-logo">
          <Logo size={52} />
          <h1>{approved ? t('login.sso.device.approvedTitle') : t('login.sso.device.title')}</h1>
          <p>{approved ? t('login.sso.device.approvedText') : t('login.sso.device.intro')}</p>
        </div>
        {!approved && (
          <>
            {error && !blocked && <div className="form-error" role="alert">{error}</div>}
            {blocked ? (
              <div className="notice-info" role="note">{blocked}</div>
            ) : request ? (
              <>
                <Facts items={[
                  [t('login.sso.device.system'), request.providerLabel],
                  [t('login.sso.device.requested'), new Date(request.requestedAt).toLocaleString(i18n.language)],
                  [t('login.sso.device.ip'), ltr(request.requestIp)],
                  [t('login.sso.device.host'), ltr(request.client.host)],
                  [t('login.sso.device.version'), ltr(request.client.version)],
                ]} />
                <div className="notice-warning" role="alert" style={{ margin: '16px 0 8px' }}>{t('login.sso.device.warning')}</div>
                <a className="btn btn-primary" style={WIDE} href={`/api/auth/sso/start?device=${encodeURIComponent(code)}`}>
                  <SsoTypeIcon type={systems?.find(s => s.id === request.providerId)?.type ?? 'oidc'} /> {t('login.sso.signInWith', { name: request.providerLabel })}
                </a>
                <button type="button" className="btn btn-secondary" style={WIDE} onClick={() => { setRequest(null); setCode(''); }}>{t('login.sso.device.otherCode')}</button>
              </>
            ) : (
              <form onSubmit={lookup}>
                <FormField label={t('login.sso.device.codeLabel')}>
                  <input className="form-input" dir="ltr" value={code} onChange={e => setCode(e.target.value.toUpperCase())} placeholder="XXXX-XXXX"
                    maxLength={11} autoComplete="off" autoCapitalize="characters" spellCheck={false} required />
                </FormField>
                <button type="submit" className="btn btn-primary" style={WIDE} disabled={checking}>
                  {checking ? <><span className="spinner" /> {t('login.sso.device.checking')}</> : t('login.sso.device.continue')}
                </button>
              </form>
            )}
          </>
        )}
        {user && <Link className="btn btn-secondary" style={WIDE} to="/dashboard/overview">{t('login.sso.device.back')}</Link>}
      </div>
    </div>
  );
}
