import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft } from 'lucide-react';
import { updateExperimentToken, type ApiError } from '../../api';
import { useAuth } from '../../AuthContext';
import { TokenUserField } from '../../components/TokenUserField';
import { useExperiment } from './ExperimentLayout';

/** Edit an experiment token on its own page (L5): the only thing it holds is the user, so the user is the only field. */
export function ExperimentTokenEditPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { tokenId } = useParams<{ tokenId: string }>();
  const { experiment, setExperiment } = useExperiment();
  const { can } = useAuth();
  const canManage = can('experiments:manage');
  const token = experiment?.tokens.find(tk => tk.id === tokenId);

  const [userId, setUserId] = useState('');
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  useEffect(() => { setUserId(token?.userId ?? ''); }, [token]);

  if (!experiment || !token) return null;
  const back = () => navigate(`/dashboard/routers/experiments/${experiment.id}/token`);

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    setErr(''); setLoading(true);
    try {
      const updated = await updateExperimentToken(experiment!.id, token!.id, userId || null);
      setExperiment(x => (x ? { ...x, tokens: x.tokens.map(tk => (tk.id === token!.id ? { ...tk, ...updated } : tk)) } : x));
      back();
    } catch (e) {
      setErr((e as ApiError).code === 'user_not_found' ? t('spendLimits.errors.userGone') : e instanceof Error ? e.message : t('experiments.token.errors.updateFailed'));
    } finally { setLoading(false); }
  }

  return (
    <div style={{ maxWidth: 560 }}>
      <button type="button" onClick={back}
        style={{ display: 'flex', alignItems: 'center', gap: 6, background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-secondary)', fontSize: '0.85rem', padding: 0, marginBottom: 24 }}>
        <ArrowLeft size={16} /> {t('experiments.tokenCreate.backToTokens')}
      </button>
      <h2 style={{ margin: '0 0 4px', fontSize: '1.05rem', fontWeight: 600 }}>{t('experiments.tokenEdit.title')}</h2>
      <p style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', marginBottom: 28 }}>{t('experiments.tokenEdit.subtitle')}</p>
      <form onSubmit={handleSave}>
        {!canManage && <div className="form-note" role="note">{t('common.readOnlyNotice', { permission: 'experiments:manage' })}</div>}
        {err && <div className="form-error" role="alert" style={{ marginBottom: 16 }}>{err}</div>}
        <fieldset className="form-lock" disabled={!canManage}>
          <div className="form-group">
            <label className="form-label">{t('routers.token.edit.token')}</label>
            <div className="form-input mono" style={{ opacity: 0.65, fontSize: '0.88rem', cursor: 'default', userSelect: 'text' }}>
              {token.tokenSnippet}••••••••
            </div>
          </div>
          <TokenUserField value={userId} onChange={setUserId} writable={canManage} />
        </fieldset>
        <div style={{ display: 'flex', gap: 10, marginTop: 28 }}>
          {canManage && (
            <button type="submit" className="btn btn-primary" disabled={loading}>
              {loading ? <span className="spinner" /> : t('routers.general.form.saveChanges')}
            </button>
          )}
          <button type="button" className="btn btn-secondary" onClick={back} disabled={loading}>{t('common.cancel')}</button>
        </div>
      </form>
    </div>
  );
}
