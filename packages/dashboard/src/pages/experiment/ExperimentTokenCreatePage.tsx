import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { Copy, Check, ArrowLeft } from 'lucide-react';
import { createExperimentToken } from '../../api';
import { useAuth } from '../../AuthContext';
import { writeToClipboard } from '../../utils/clipboard';
import { RouterTokenValueField, routerTokenValueBlocks, routerTokenSubmitError, type RouterTokenMode } from '../../components/RouterTokenValueField';
import { TokenUserField } from '../../components/TokenUserField';
import { useExperiment } from './ExperimentLayout';

/** New experiment token on its own page (L5), twin of RouterTokenCreatePage without labels, scopes and tags. */
export function ExperimentTokenCreatePage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { experiment, setExperiment } = useExperiment();
  const { can } = useAuth();
  const canManage = can('experiments:manage');

  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  const [copied, setCopied] = useState(false);
  const [mode, setMode] = useState<RouterTokenMode>('generate');
  const [value, setValue] = useState('');
  const [valueErr, setValueErr] = useState<string | undefined>();
  const [userId, setUserId] = useState('');
  const [revealed, setRevealed] = useState<string | null>(null);

  if (!experiment) return null;
  const back = () => navigate(`/dashboard/routers/experiments/${experiment.id}/token`);

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    if (routerTokenValueBlocks(mode, value)) return;
    setErr(''); setValueErr(undefined); setLoading(true);
    try {
      const result = await createExperimentToken(experiment!.id, mode === 'manual' ? value.trim() : undefined, userId || undefined);
      setExperiment(x => (x ? { ...x, tokens: [...x.tokens, result.tokenInfo] } : x));
      setRevealed(result.token);
    } catch (e) {
      const where = routerTokenSubmitError(t, e, 'experiments:manage', t('experiments.token.errors.createFailed'));
      setValueErr(where.field); setErr(where.form ?? '');
    } finally {
      setLoading(false);
    }
  }

  async function copyToken(token: string) {
    try {
      await writeToClipboard(token);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setErr(t('experiments.token.errors.copyFailed'));
    }
  }

  return (
    <div style={{ maxWidth: 560 }}>
      <button type="button" onClick={back}
        style={{ display: 'flex', alignItems: 'center', gap: 6, background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-secondary)', fontSize: '0.85rem', padding: 0, marginBottom: 24 }}>
        <ArrowLeft size={16} /> {t('experiments.tokenCreate.backToTokens')}
      </button>

      <h2 style={{ margin: '0 0 4px', fontSize: '1.05rem', fontWeight: 600 }}>{t('experiments.tokenCreate.title')}</h2>
      <p style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', marginBottom: 28 }}>
        {t('experiments.tokenCreate.subtitle')}
      </p>

      {revealed ? (
        <>
          {err && <div className="form-error" role="alert" style={{ marginBottom: 16 }}>{err}</div>}
          <div style={{ padding: 16, background: 'rgba(34,197,94,0.07)', border: '1px solid rgba(34,197,94,0.25)', borderRadius: 8, marginBottom: 24 }}>
            <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 10 }}>
              {t('experiments.token.created')}
            </p>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <div className="token-box" dir="ltr" style={{ flex: 1, margin: 0, wordBreak: 'break-all', fontSize: '0.82rem' }}>{revealed}</div>
              <button className="btn btn-secondary" onClick={() => copyToken(revealed)} style={{ flexShrink: 0 }}>
                {copied ? <Check size={15} /> : <Copy size={15} />} {copied ? t('experiments.token.copied') : t('experiments.token.copy')}
              </button>
            </div>
          </div>
          <button className="btn btn-primary" onClick={back}>{t('experiments.tokenCreate.done')}</button>
        </>
      ) : (
        <form onSubmit={handleCreate}>
          {!canManage && <div className="form-note" role="note">{t('common.readOnlyNotice', { permission: 'experiments:manage' })}</div>}
          {err && <div className="form-error" role="alert" style={{ marginBottom: 16 }}>{err}</div>}
          <fieldset className="form-lock" disabled={!canManage}>
            <RouterTokenValueField mode={mode} onModeChange={setMode} value={value}
              onChange={v => { setValue(v); setValueErr(undefined); }} serverError={valueErr} />
            <TokenUserField value={userId} onChange={setUserId} writable={canManage} />
          </fieldset>
          <div style={{ display: 'flex', gap: 10, marginTop: 28 }}>
            {canManage && (
              <button type="submit" className="btn btn-primary" disabled={loading || routerTokenValueBlocks(mode, value)}>
                {loading ? <span className="spinner" /> : t('experiments.tokenCreate.createButton')}
              </button>
            )}
            <button type="button" className="btn btn-secondary" onClick={back} disabled={loading}>
              {t('common.cancel')}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
