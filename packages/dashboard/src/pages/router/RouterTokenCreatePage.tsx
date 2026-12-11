import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router-dom';
import { Copy, Check, ArrowLeft, Plus, X } from 'lucide-react';
import { createRouterToken } from '../../api';
import { useRouter } from './RouterLayout';
import { writeToClipboard } from '../../utils/clipboard';
import { LabelInput } from './RouterTokenTab';
import { useAuth } from '../../AuthContext';
import { TokenUserField } from '../../components/TokenUserField';
import { RouterTokenValueField, routerTokenValueBlocks, routerTokenSubmitError, type RouterTokenMode } from '../../components/RouterTokenValueField';

export function RouterTokenCreatePage() {
  const { t } = useTranslation();
  const { id: routerId } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { router, setRouter } = useRouter();
  const { can } = useAuth();
  const canWrite = can('token:write') || can('router:write');

  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  const [copied, setCopied] = useState(false);

  // Create state
  const [createLabels, setCreateLabels] = useState<string[]>([]);
  const [createLabelInput, setCreateLabelInput] = useState('');
  const [userId, setUserId] = useState('');
  const [createScopes, setCreateScopes] = useState<string[]>([]);
  const [createScopeInput, setCreateScopeInput] = useState('');
  const [createTags, setCreateTags] = useState<Record<string, string>>({});
  const [newTagKey, setNewTagKey] = useState('');
  const [newTagVal, setNewTagVal] = useState('');
  const [revealedToken, setRevealedToken] = useState<string | null>(null);
  const [mode, setMode] = useState<RouterTokenMode>('generate');
  const [value, setValue] = useState('');
  const [valueErr, setValueErr] = useState<string | undefined>();

  if (!router) return null;

  const allLabels = Array.from(new Set((router.tokens || []).flatMap(t => t.labels || []))).sort();
  const allScopes = Array.from(new Set((router.tokens || []).flatMap(t => t.scopes || []))).sort();

  async function copyToClipboard(token: string) {
    const success = () => { setCopied(true); setTimeout(() => setCopied(false), 2000); };
    try {
      await writeToClipboard(token);
      success();
    } catch {
      setErr(t('routers.token.create.copyFailed'));
    }
  }

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    if (!routerId || routerTokenValueBlocks(mode, value)) return;
    setErr(''); setValueErr(undefined); setLoading(true);
    try {
      const result = await createRouterToken(routerId, createLabels, Object.keys(createTags).length ? createTags : undefined, createScopes.length ? createScopes : undefined, mode === 'manual' ? value.trim() : undefined, userId || undefined);
      setRouter(p => p ? { ...p, tokens: [...(p.tokens || []), result.tokenInfo] } : p);
      setRevealedToken(result.token);
    } catch (e) {
      const where = routerTokenSubmitError(t, e, 'token:write', t('routers.token.create.errors.createFailed'));
      setValueErr(where.field); setErr((e as { code?: string }).code === 'user_not_found' ? t('spendLimits.errors.userGone') : where.form ?? '');
    }
    finally { setLoading(false); }
  }

  function goBack() {
    navigate(`/dashboard/routers/${routerId}/token`);
  }

  return (
    <div className="page-body">
      <div style={{ maxWidth: 560 }}>


        <button type="button" onClick={goBack}
          style={{ display: 'flex', alignItems: 'center', gap: 6, background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-secondary)', fontSize: '0.85rem', padding: 0, marginBottom: 24 }}>
          <ArrowLeft size={16} /> {t('routers.token.create.backToTokens')}
        </button>

        <h2 style={{ margin: '0 0 4px', fontSize: '1.05rem', fontWeight: 600 }}>{t('routers.token.create.title')}</h2>
        <p style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', marginBottom: 28 }}>
          {t('routers.token.create.subtitle')}
        </p>

        {revealedToken ? (
          <>
            <div style={{
              padding: 16, background: 'rgba(34,197,94,0.07)',
              border: '1px solid rgba(34,197,94,0.25)', borderRadius: 8, marginBottom: 24,
            }}>
              <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 10 }}>
                {t('routers.token.create.tokenCreated')}
              </p>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <div className="token-box" dir="ltr" style={{ flex: 1, margin: 0, wordBreak: 'break-all', fontSize: '0.82rem' }}>
                  {revealedToken}
                </div>
                <button className="btn btn-secondary" onClick={() => copyToClipboard(revealedToken)} style={{ flexShrink: 0 }}>
                  {copied ? <Check size={15} /> : <Copy size={15} />}
                  {copied ? t('routers.token.create.copied') : t('routers.token.create.copy')}
                </button>
              </div>
            </div>
            <button className="btn btn-primary" onClick={goBack}>{t('routers.token.create.done')}</button>
          </>
        ) : (
          <form onSubmit={handleCreate}>
            {!canWrite && <div className="form-note" role="note">{t('common.readOnlyNotice', { permission: 'token:write' })}</div>}
            {err && <div className="form-error" role="alert" style={{ marginBottom: 16 }}>{err}</div>}
            <fieldset className="form-lock" disabled={!canWrite}>

            <RouterTokenValueField mode={mode} onModeChange={setMode} value={value}
              onChange={v => { setValue(v); setValueErr(undefined); }} serverError={valueErr} />

            <TokenUserField value={userId} onChange={setUserId} writable={canWrite} passthrough={router.kind === 'passthrough'} />

            <div className="form-group">
              <label className="form-label">
                {t('routers.token.create.labels')} <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>({t('routers.token.create.optional')})</span>
              </label>
              <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 8 }}>
                {t('routers.token.create.labelsHint')}
              </p>
              <LabelInput labels={createLabels} setLabels={setCreateLabels} input={createLabelInput} setInput={setCreateLabelInput} allLabels={allLabels} />
            </div>

            <div className="form-group">
              <label className="form-label">
                {t('routers.token.create.scopes')} <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>({t('routers.token.create.optional')})</span>
              </label>
              <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 8 }}>
                {t('routers.token.create.scopesHint')}
              </p>
              <LabelInput labels={createScopes} setLabels={setCreateScopes} input={createScopeInput} setInput={setCreateScopeInput} allLabels={allScopes} />
            </div>

            <div className="form-group">
              <label className="form-label">
                {t('routers.token.create.tags')} <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>({t('routers.token.create.optional')})</span>
              </label>
              <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 8 }}>
                {t('routers.token.create.tagsHint')}
              </p>
              {Object.entries(createTags).map(([k, v]) => (
                <div key={k} style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 }}>
                  <span className="mono" style={{ fontSize: '0.82rem', flex: 1, color: 'var(--text-primary)' }}>{k}={v}</span>
                  <button type="button" onClick={() => setCreateTags(t => { const n = { ...t }; delete n[k]; return n; })}
                    style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', display: 'flex', padding: 2 }}>
                    <X size={13} />
                  </button>
                </div>
              ))}
              <div style={{ display: 'flex', gap: 6 }}>
                <input className="form-input" placeholder={t('routers.token.create.keyPlaceholder')} value={newTagKey} onChange={e => setNewTagKey(e.target.value)} style={{ flex: 1 }} />
                <input className="form-input" placeholder={t('routers.token.create.valuePlaceholder')} value={newTagVal} onChange={e => setNewTagVal(e.target.value)} style={{ flex: 1 }} />
                <button type="button" className="btn btn-secondary" style={{ padding: '0 10px' }}
                  disabled={!newTagKey.trim()}
                  onClick={() => { if (newTagKey.trim()) { setCreateTags(t => ({ ...t, [newTagKey.trim()]: newTagVal })); setNewTagKey(''); setNewTagVal(''); } }}>
                  <Plus size={14} />
                </button>
              </div>
            </div>

            </fieldset>
            <div style={{ display: 'flex', gap: 10, marginTop: 28 }}>
              {canWrite && (
                <button type="submit" className="btn btn-primary" disabled={loading || routerTokenValueBlocks(mode, value)}>
                  {loading ? <span className="spinner" /> : t('routers.token.create.createButton')}
                </button>
              )}
              <button type="button" className="btn btn-secondary" onClick={goBack} disabled={loading}>
                {t('routers.token.create.cancel')}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
