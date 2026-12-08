import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus, Trash2, Key, Copy, Check } from 'lucide-react';
import { createExperimentToken, deleteExperimentToken } from '../../api';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { CopyBlock } from '../../components/CopyBlock';
import { GatewayUrlNotice } from '../../components/GatewayUrlNotice';
import { useGatewayInfo } from '../../hooks/useGatewayUrl';
import { writeToClipboard } from '../../utils/clipboard';
import { useAuth } from '../../AuthContext';
import { useExperiment } from './ExperimentLayout';

export function ExperimentTokenTab() {
  const { t } = useTranslation();
  const gateway = useGatewayInfo();
  const { experiment, setExperiment } = useExperiment();
  const { can } = useAuth();
  const canManage = can('experiments:manage');

  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  const [revealed, setRevealed] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [confirmState, setConfirmState] = useState<{ message: string; onConfirm: () => void } | null>(null);

  if (!experiment) return null;
  const tokens = experiment.tokens;

  async function handleCreate() {
    setErr(''); setLoading(true);
    try {
      const result = await createExperimentToken(experiment!.id);
      setExperiment(e => (e ? { ...e, tokens: [...e.tokens, result.tokenInfo] } : e));
      setRevealed(result.token);
    } catch (e) {
      setErr(e instanceof Error ? e.message : t('experiments.token.errors.createFailed'));
    } finally {
      setLoading(false);
    }
  }

  function handleDelete(tokenId: string, snippet: string) {
    setConfirmState({
      message: t('experiments.token.revokeConfirm', { snippet }),
      onConfirm: async () => {
        setConfirmState(null);
        setErr(''); setLoading(true);
        try {
          await deleteExperimentToken(experiment!.id, tokenId);
          setExperiment(e => (e ? { ...e, tokens: e.tokens.filter(tk => tk.id !== tokenId) } : e));
        } catch (e) {
          setErr(e instanceof Error ? e.message : t('experiments.token.errors.revokeFailed'));
        } finally {
          setLoading(false);
        }
      },
    });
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
    <>
      {err && <div className="form-error" style={{ marginBottom: 16 }}>{err}</div>}

      <p className="section-desc" style={{ marginTop: 0 }}>
        {t('experiments.token.desc')}
      </p>

      <div style={{ maxWidth: 620, marginBottom: 24 }}>
        <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 8 }}>
          {t('experiments.token.baseUrlLabel')}
        </div>
        {gateway === null ? <div className="spinner" /> : <CopyBlock text={`${gateway.url}/v1`} />}
        <GatewayUrlNotice loopback={gateway?.loopback} style={{ marginTop: 8 }} />
      </div>

      {revealed && (
        <div style={{ padding: 16, background: 'rgba(34,197,94,0.07)', border: '1px solid rgba(34,197,94,0.25)', borderRadius: 8, marginBottom: 24 }}>
          <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 10 }}>
            {t('experiments.token.created')}
          </p>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <div className="token-box" style={{ flex: 1, margin: 0, wordBreak: 'break-all', fontSize: '0.82rem' }}>{revealed}</div>
            <button className="btn btn-secondary" onClick={() => copyToken(revealed)} style={{ flexShrink: 0 }}>
              {copied ? <Check size={15} /> : <Copy size={15} />} {copied ? t('experiments.token.copied') : t('experiments.token.copy')}
            </button>
          </div>
        </div>
      )}

      {canManage && (
        <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 20 }}>
          <button className="btn btn-primary" onClick={handleCreate} disabled={loading}>
            <Plus size={16} /> {t('experiments.token.newToken')}
          </button>
        </div>
      )}

      {tokens.length === 0 ? (
        <div className="empty-state">
          <Key size={36} />
          <p>{t('experiments.token.empty')}</p>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {tokens.map(token => (
            <div key={token.id} style={{
              background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 8,
              padding: '16px 20px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16,
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Key size={16} style={{ color: 'var(--text-muted)' }} />
                <span className="mono" style={{ fontSize: '1rem', fontWeight: 500, color: 'var(--text-primary)' }}>
                  {token.tokenSnippet}<span style={{ opacity: 0.5 }}>••••••••</span>
                </span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 24 }}>
                <div style={{ textAlign: 'right', display: 'flex', flexDirection: 'column', gap: 2 }}>
                  <span style={{ fontSize: '0.7rem', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>{t('experiments.token.columns.created')}</span>
                  <span style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>
                    {new Date(token.createdAt).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })}
                  </span>
                </div>
                <div style={{ textAlign: 'right', display: 'flex', flexDirection: 'column', gap: 2 }}>
                  <span style={{ fontSize: '0.7rem', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>{t('experiments.token.columns.lastUsed')}</span>
                  <span style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>
                    {token.lastUsedAt ? new Date(token.lastUsedAt).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '—'}
                  </span>
                </div>
                {canManage && (
                  <button className="btn-icon danger" disabled={loading} title={t('experiments.token.revokeTitle')}
                    onClick={() => handleDelete(token.id, token.tokenSnippet || '')}>
                    <Trash2 size={16} />
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {confirmState && (
        <ConfirmDialog message={confirmState.message} onConfirm={confirmState.onConfirm} onCancel={() => setConfirmState(null)} />
      )}
    </>
  );
}
