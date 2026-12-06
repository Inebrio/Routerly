import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { startOpenAILogin, getOpenAILogin, cancelOpenAILogin, type OpenAILogin } from '../api';

interface Props {
  label?: string | undefined;
  connectionId?: string | undefined;
  /** Called with the connection id once the login completed. */
  onConnected: (connectionId: string) => void;
}

/** Device-code login for an OpenAI (ChatGPT) account: shows link + code, polls until done. */
export function OpenAILoginPanel({ label, connectionId, onConnected }: Props) {
  const { t } = useTranslation();
  const [login, setLogin] = useState<OpenAILogin | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const loginRef = useRef<OpenAILogin | null>(null);
  loginRef.current = login;

  useEffect(() => {
    if (!login || login.status !== 'pending') return;
    const timer = setTimeout(async () => {
      try {
        const next = await getOpenAILogin(login.loginId);
        setLogin(next);
        if (next.status === 'completed' && next.connectionId) onConnected(next.connectionId);
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e));
        setLogin(null);
      }
    }, Math.max(1, login.interval) * 1000);
    return () => clearTimeout(timer);
  }, [login, onConnected]);

  // Leaving the page cancels the pending login.
  useEffect(() => () => {
    const l = loginRef.current;
    if (l?.status === 'pending') void cancelOpenAILogin(l.loginId).catch(() => undefined);
  }, []);

  async function begin() {
    setBusy(true); setErr('');
    try {
      setLogin(await startOpenAILogin({ label: label || undefined, connectionId }));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally { setBusy(false); }
  }

  async function cancel() {
    if (login) await cancelOpenAILogin(login.loginId).catch(() => undefined);
    setLogin(null);
  }

  const failed = login && login.status !== 'pending' && login.status !== 'completed';
  return (
    <div className="form-group" data-testid="openai-login-panel">
      <label className="form-label">{t('connections.form.oauth.connectTitle')}</label>
      <p className="form-hint" style={{ marginBottom: 8 }}>{t('connections.form.oauth.connectDesc')}</p>
      {err && <div className="form-error">{err}</div>}
      {login?.status === 'pending' && (
        <div style={{ marginBottom: 8 }}>
          <div>{t('connections.form.oauth.openUrl')}</div>
          <a href={login.verificationUrl} target="_blank" rel="noreferrer">{login.verificationUrl}</a>
          <div style={{ fontSize: '1.4rem', fontWeight: 600, letterSpacing: 2, margin: '6px 0' }} data-testid="openai-user-code">{login.userCode}</div>
          <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
            <span className="spinner" style={{ width: 12, height: 12, marginRight: 6 }} />{t('connections.form.oauth.waiting')}
          </div>
        </div>
      )}
      {login?.status === 'completed' && <div style={{ color: 'var(--success, #4ade80)' }}>{t('connections.form.oauth.connected')}</div>}
      {failed && <div className="form-error">{t('connections.form.oauth.failed', { status: login.status })}{login.error ? `: ${login.error}` : ''}</div>}
      {login?.status === 'pending' ? (
        <button type="button" className="btn btn-secondary" onClick={cancel}>{t('connections.form.oauth.cancelLogin')}</button>
      ) : login?.status !== 'completed' && (
        <button type="button" className="btn btn-primary" onClick={begin} disabled={busy}>
          {failed ? t('connections.form.oauth.retry') : connectionId ? t('connections.form.oauth.reconnectButton') : t('connections.form.oauth.connectButton')}
        </button>
      )}
    </div>
  );
}
