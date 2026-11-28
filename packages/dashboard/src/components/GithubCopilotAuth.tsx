import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { LogIn, Check } from 'lucide-react';
import { startGithubCopilotDeviceFlow, pollGithubCopilotDeviceFlow, type ApiError } from '../api';
import { CopyCode } from './ConnectionCredentialsFields';

interface Props {
  editing: boolean;
  /** Whether the current user may start the authorization (connections:manage). */
  canManage: boolean;
  /** Called with the single-use id of the finished authorization ('' while a new one runs). */
  onAuthorized: (authorizationId: string) => void;
}

type Phase = 'idle' | 'waiting' | 'done';

/** The credential of a github-copilot connection: GitHub device flow instead of a typed token. */
export function GithubCopilotAuth({ editing, canManage, onAuthorized }: Props) {
  const { t } = useTranslation();
  const [phase, setPhase] = useState<Phase>('idle');
  const [code, setCode] = useState<{ userCode: string; verificationUri: string } | null>(null);
  const [error, setError] = useState('');
  const cancelled = useRef(false);

  useEffect(() => {
    cancelled.current = false;
    return () => { cancelled.current = true; };
  }, []);

  function fail(message: string) { setPhase('idle'); setError(message); }

  async function authorize() {
    setPhase('waiting'); setError(''); setCode(null); onAuthorized('');
    try {
      const d = await startGithubCopilotDeviceFlow();
      setCode({ userCode: d.userCode, verificationUri: d.verificationUri });
      let interval = d.interval;
      const deadline = Date.now() + d.expiresIn * 1000;
      while (!cancelled.current) {
        await new Promise(r => setTimeout(r, interval * 1000));
        if (cancelled.current) return;
        if (Date.now() > deadline) return fail(t('connections.form.copilot.expired'));
        const r = await pollGithubCopilotDeviceFlow(d.deviceCode);
        if (cancelled.current) return;
        if (r.status === 'authorized') { onAuthorized(r.authorizationId); setPhase('done'); return; }
        if (r.status === 'slow_down') interval += 5;
        if (r.status === 'expired') return fail(t('connections.form.copilot.expired'));
        if (r.status === 'denied') return fail(t('connections.form.copilot.denied'));
        if (r.status === 'no_access') return fail(t('connections.form.copilot.noAccess'));
      }
    } catch (e) {
      fail((e as ApiError).code === 'github_unreachable'
        ? t('connections.form.copilot.unreachable')
        : (e as Error).message);
    }
  }

  return (
    <div className="form-group">
      <div className="notice-warning" role="note" style={{ marginBottom: 12 }}>
        {t('connections.form.copilot.termsNote')}
      </div>

      {canManage && (
        <button type="button" className="btn btn-secondary" onClick={authorize} disabled={phase === 'waiting'}>
          {phase === 'waiting' ? <span className="spinner" /> : <LogIn size={14} />}{' '}
          {editing ? t('connections.form.copilot.reauthorize') : t('connections.form.copilot.authorize')}
        </button>
      )}
      {canManage && !editing && phase === 'idle' && !error && (
        <p className="form-hint">{t('connections.form.copilot.authorizeFirst')}</p>
      )}

      {phase === 'waiting' && code && (
        <div role="status">
          <p className="form-hint" style={{ marginBottom: 8 }}>
            {t('connections.form.copilot.openStep')}{' '}
            <a href={code.verificationUri} target="_blank" rel="noreferrer">{code.verificationUri}</a>
          </p>
          <CopyCode text={code.userCode} />
          <p className="form-hint">{t('connections.form.copilot.waiting')}</p>
        </div>
      )}
      {phase === 'done' && (
        <p className="form-hint text-success" role="status">
          <Check size={14} aria-hidden="true" /> {t('connections.form.copilot.authorized')}
        </p>
      )}
      {error && <div className="form-error" role="alert" style={{ marginTop: 10, marginBottom: 0 }}>{error}</div>}
    </div>
  );
}
