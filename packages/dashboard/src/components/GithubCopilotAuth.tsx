import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { LogIn, Check } from 'lucide-react';
import { startGithubCopilotDeviceFlow, pollGithubCopilotDeviceFlow, getConnectionUpstreamModels } from '../api';
import { CopyCode } from './ConnectionCredentialsFields';

interface Props {
  /** Existing connection id when editing; enables the account model list. */
  connectionId?: string | undefined;
  /** Called with the GitHub token once the user has authorized the device code. */
  onToken: (token: string) => void;
  /** Whether the current user may start the authorization (connections:manage). */
  canManage: boolean;
}

type Phase = 'idle' | 'waiting' | 'done' | 'error';

export function GithubCopilotAuth({ connectionId, onToken, canManage }: Props) {
  const { t } = useTranslation();
  const [phase, setPhase] = useState<Phase>('idle');
  const [code, setCode] = useState<{ userCode: string; verificationUri: string } | null>(null);
  const [msg, setMsg] = useState('');
  const [models, setModels] = useState<string[] | null>(null);
  const cancelled = useRef(false);

  useEffect(() => () => { cancelled.current = true; }, []);

  async function authorize() {
    setPhase('waiting'); setMsg(''); setCode(null);
    try {
      const d = await startGithubCopilotDeviceFlow();
      setCode({ userCode: d.userCode, verificationUri: d.verificationUri });
      let interval = d.interval;
      const deadline = Date.now() + d.expiresIn * 1000;
      while (!cancelled.current) {
        if (Date.now() > deadline) throw new Error(t('connections.form.copilot.expired'));
        await new Promise(r => setTimeout(r, interval * 1000));
        if (cancelled.current) return;
        const r = await pollGithubCopilotDeviceFlow(d.deviceCode);
        if (r.status === 'authorized') { onToken(r.accessToken); setPhase('done'); return; }
        if (r.status === 'slow_down') interval += 5;
        if (r.status === 'expired') throw new Error(t('connections.form.copilot.expired'));
        if (r.status === 'denied') throw new Error(t('connections.form.copilot.denied'));
      }
    } catch (e) {
      setPhase('error'); setMsg(e instanceof Error ? e.message : String(e));
    }
  }

  async function loadModels() {
    if (!connectionId) return;
    setMsg('');
    try { setModels((await getConnectionUpstreamModels(connectionId)).models); }
    catch (e) { setMsg(e instanceof Error ? e.message : String(e)); }
  }

  return (
    <div className="form-group">
      <div style={{
        padding: '12px 14px', marginBottom: 12, fontSize: '0.82rem', lineHeight: 1.6,
        background: 'color-mix(in srgb, var(--color-warning, #f59e0b) 10%, transparent)',
        border: '1px solid color-mix(in srgb, var(--color-warning, #f59e0b) 40%, transparent)',
        borderRadius: 8, color: 'var(--text-primary)',
      }}>
        {t('connections.form.copilot.termsNote')}
      </div>

      {canManage && (
        <button type="button" className="btn btn-secondary" onClick={authorize} disabled={phase === 'waiting'}>
          {phase === 'waiting' ? <span className="spinner" /> : <LogIn size={14} />}{' '}
          {connectionId ? t('connections.form.copilot.reauthorize') : t('connections.form.copilot.authorize')}
        </button>
      )}

      {phase === 'waiting' && code && (
        <div style={{ marginTop: 12, fontSize: '0.85rem' }}>
          <p style={{ margin: '0 0 6px' }}>
            {t('connections.form.copilot.openStep')}{' '}
            <a href={code.verificationUri} target="_blank" rel="noreferrer">{code.verificationUri}</a>
          </p>
          <CopyCode text={code.userCode} />
          <p style={{ margin: '6px 0 0', color: 'var(--text-muted)' }}>{t('connections.form.copilot.waiting')}</p>
        </div>
      )}
      {phase === 'done' && (
        <div style={{ marginTop: 8, fontSize: '0.82rem', color: '#4ade80', display: 'flex', alignItems: 'center', gap: 6 }}>
          <Check size={14} /> {t('connections.form.copilot.authorized')}
        </div>
      )}
      {msg && <div style={{ marginTop: 8, fontSize: '0.82rem', color: '#f87171' }}>{msg}</div>}

      {connectionId && (
        <div style={{ marginTop: 12 }}>
          <button type="button" className="btn btn-secondary" onClick={loadModels}>
            {t('connections.form.copilot.showModels')}
          </button>
          {models && (
            <ul style={{ margin: '8px 0 0 1.2rem', padding: 0, fontSize: '0.82rem' }}>
              {models.length === 0
                ? <li>{t('connections.form.copilot.noModels')}</li>
                : models.map(m => <li key={m}><code>{m}</code></li>)}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
