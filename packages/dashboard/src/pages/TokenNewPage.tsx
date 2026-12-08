import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { ArrowLeft } from 'lucide-react';
import { API_TOKEN_MAX_DAYS, TOKEN_ERROR_CODES, type TokenAudience } from '@routerly/shared';
import { createMyAccessToken, getMe, type ApiError } from '../api';
import { CopyBlock } from '../components/CopyBlock';
import { McpClientGuide } from '../components/McpClientGuide';
import { PermissionPicker } from '../components/PermissionPicker';
import { useGatewayInfo } from '../hooks/useGatewayUrl';
import { GatewayUrlNotice } from '../components/GatewayUrlNotice';


const SECTION_TITLE: React.CSSProperties = {
  fontSize: '0.8rem', textTransform: 'uppercase', letterSpacing: '0.05em',
  color: 'var(--text-muted)', marginBottom: 10,
};
const HINT: React.CSSProperties = { fontSize: '0.8rem', color: 'var(--text-secondary)', margin: '6px 0 0' };
const BACK = '/dashboard/profile/tokens';

const isoDay = (offsetDays: number) => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);

/**
 * Creating a personal access token, on its own page rather than in a form
 * inside the tab: the value is shown exactly once, and the wiring that follows
 * only makes sense while it is on screen. One page for both uses: an `api`
 * token (management API and CLI) has a mandatory expiry and a permission scope;
 * an `mcp` token has an optional expiry and, without a scope, only reads.
 */
export function TokenNewPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();

  const [audience, setAudience] = useState<TokenAudience>('api');
  const [name, setName] = useState('');
  const [expiry, setExpiry] = useState(isoDay(90));
  const [held, setHeld] = useState<string[] | null>(null);
  const [scope, setScope] = useState<string[]>([]);
  const [limitScope, setLimitScope] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [revealed, setRevealed] = useState('');
  const gateway = useGatewayInfo();

  useEffect(() => {
    getMe().then(me => setHeld(me.permissions ?? [])).catch(e => { setHeld([]); setError(errorText(e)); });
  }, []);

  function errorText(e: unknown): string {
    const code = (e as ApiError | undefined)?.code;
    if (code && (TOKEN_ERROR_CODES as readonly string[]).includes(code)) {
      return t(`profile.tokens.errors.${code}`, { days: API_TOKEN_MAX_DAYS, defaultValue: e instanceof Error ? e.message : '' });
    }
    return e instanceof Error ? e.message : t('profile.tokens.errors.createFailed');
  }

  function pickAudience(a: TokenAudience) {
    setAudience(a);
    setExpiry(a === 'api' ? isoDay(90) : '');
  }

  const scoped = audience === 'api' || limitScope;
  const noPermissions = held !== null && held.length === 0;
  const canSubmit = !busy && name.trim() !== '' && (audience === 'mcp' || expiry !== '') && (!scoped || scope.length > 0);

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      // The date input yields a plain day; the token stays valid through its end.
      const created = await createMyAccessToken({
        name: name.trim(),
        audience,
        ...(expiry ? { expiresAt: new Date(`${expiry}T23:59:59Z`).toISOString() } : {}),
        ...(scoped ? { permissions: scope } : {}),
      });
      setRevealed(created.token);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const back = () => navigate(BACK);

  return (
    <>
      <div className="page-header">
        <button className="btn-icon" onClick={back} style={{ marginBottom: 16, display: 'inline-flex', padding: 4, width: 'fit-content' }}>
          <ArrowLeft size={16} />
          <span style={{ marginInlineStart: 6, fontSize: '0.8rem', fontWeight: 500 }}>{t('profile.tokens.new.back')}</span>
        </button>
        <h1>{t('profile.tokens.new.title')}</h1>
        <p>{t('profile.tokens.new.subtitle')}</p>
      </div>

      <div className="page-body" style={{ display: 'flex', flexDirection: 'column', gap: 28, maxWidth: 760 }}>
        {error && <div className="form-error">{error}</div>}

        {revealed === '' ? (
          <form onSubmit={handleCreate} style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
            <fieldset className="form-group" style={{ margin: 0, border: 'none', padding: 0 }}>
              <legend className="form-label">{t('profile.tokens.new.useLabel')}</legend>
              {(['api', 'mcp'] as const).map(a => (
                <label key={a} style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: '0.85rem', marginBottom: 6 }}>
                  <input type="radio" name="token-audience" checked={audience === a} onChange={() => pickAudience(a)} style={{ accentColor: 'var(--primary)', marginTop: 3 }} />
                  <span>
                    <strong>{t(`profile.tokens.use.${a}`)}</strong>
                    <span style={{ display: 'block', color: 'var(--text-secondary)' }}>{t(`profile.tokens.new.useHint.${a}`)}</span>
                  </span>
                </label>
              ))}
            </fieldset>

            <div className="form-group" style={{ margin: 0 }}>
              <label className="form-label" htmlFor="token-name">{t('profile.tokens.new.nameLabel')}</label>
              <input id="token-name" type="text" className="form-input" value={name} onChange={e => setName(e.target.value)}
                placeholder={t('profile.tokens.new.namePlaceholder')} maxLength={60} required autoFocus />
              <p style={HINT}>{t('profile.tokens.new.nameHint')}</p>
            </div>

            <div className="form-group" style={{ margin: 0 }}>
              <label className="form-label" htmlFor="token-expiry">{t('profile.tokens.new.expiryLabel')}</label>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <input id="token-expiry" type="date" className="form-input" value={expiry} onChange={e => setExpiry(e.target.value)}
                  required={audience === 'api'}
                  {...(audience === 'api' ? { min: isoDay(1), max: isoDay(API_TOKEN_MAX_DAYS - 1) } : {})} />
                {audience === 'mcp' && expiry !== '' && (
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => setExpiry('')}>{t('profile.tokens.new.clearExpiry')}</button>
                )}
              </div>
              <p style={HINT}>{audience === 'api' ? t('profile.tokens.new.expiryHint.api', { days: API_TOKEN_MAX_DAYS }) : t('profile.tokens.new.expiryHint.mcp')}</p>
            </div>

            <fieldset className="form-group" style={{ margin: 0, border: 'none', padding: 0 }}>
              <legend className="form-label">{t('profile.tokens.new.scopeLabel')}</legend>
              {audience === 'mcp' && (
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: '0.85rem', marginBottom: 10 }}>
                  <input type="checkbox" checked={limitScope} onChange={e => setLimitScope(e.target.checked)} style={{ accentColor: 'var(--primary)' }} />
                  {t('profile.tokens.new.limitScope')}
                </label>
              )}
              {scoped && (held === null
                ? <div className="spinner" />
                : noPermissions
                  ? <p style={HINT}>{t('profile.tokens.new.noPermissions')}</p>
                  : <PermissionPicker available={held} value={scope} onChange={setScope} presets />)}
              <p style={HINT}>{scoped ? t('profile.tokens.new.scopeHint') : t('profile.tokens.new.scopeMcpReadOnlyHint')}</p>
            </fieldset>

            <div style={{ display: 'flex', gap: 10 }}>
              <button type="submit" className="btn btn-primary" disabled={!canSubmit}>
                {busy ? t('profile.tokens.new.creatingButton') : t('profile.tokens.new.createButton')}
              </button>
              <button type="button" className="btn btn-secondary" onClick={back} disabled={busy}>
                {t('profile.tokens.new.cancelButton')}
              </button>
            </div>
          </form>
        ) : (
          <>
            <section>
              <div style={SECTION_TITLE}>{t('profile.tokens.new.tokenSection.title')}</div>
              <p style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', margin: '0 0 10px' }}>
                {t('profile.tokens.new.tokenSection.hint')}
              </p>
              <CopyBlock text={revealed} />
            </section>

            {audience === 'api' ? (
              <section>
                <div style={SECTION_TITLE}>{t('profile.tokens.new.usageSection.title')}</div>
                <p style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', margin: '0 0 10px' }}>
                  {t('profile.tokens.new.usageSection.hint')}
                </p>
                {gateway === null
                  ? <div className="spinner" />
                  : <CopyBlock text={`routerly auth login --url ${gateway.url} --token ${revealed}`} />}
                <GatewayUrlNotice loopback={gateway?.loopback} style={{ marginTop: 8 }} />
              </section>
            ) : (
              <>
                <section>
                  <div style={SECTION_TITLE}>{t('profile.tokens.new.connectSection.title')}</div>
                  <p style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', margin: '0 0 12px' }}>
                    {t('profile.tokens.new.connectSection.hint')}
                  </p>
                  <McpClientGuide token={revealed} />
                </section>
                <section>
                  <div style={SECTION_TITLE}>{t('profile.tokens.new.bridgeSection.title')}</div>
                  <p style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', margin: '0 0 10px' }}>
                    {t('profile.tokens.new.bridgeSection.hint')}
                  </p>
                  <CopyBlock text="routerly mcp serve" />
                </section>
              </>
            )}

            <div>
              <button className="btn btn-primary" onClick={back}>{t('profile.tokens.new.doneButton')}</button>
            </div>
          </>
        )}
      </div>
    </>
  );
}
