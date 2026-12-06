import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { KeyRound, Unplug } from 'lucide-react';
import {
  startMcpOAuth, disconnectMcpOAuth, getMcpOAuthRedirectUri,
  type ApiError, type McpServerView,
} from '../api';
import { Toggle } from './Toggle';
import { AdvancedSettings } from './AdvancedSettings';
import { ConfirmDialog } from './ConfirmDialog';
import { CopyBlock } from './CopyBlock';
import type { useFieldErrors } from '../hooks/useFieldErrors';

export interface OAuthDraft { on: boolean; clientId: string; secret: string; secretStored: boolean; removeSecret: boolean; scope: string }

export const oauthDraft = (s?: McpServerView): OAuthDraft => ({
  on: !!s?.auth, clientId: s?.auth?.clientId ?? '', secret: '', secretStored: !!s?.auth?.hasClientSecret, removeSecret: false, scope: s?.auth?.scope ?? '',
});

/** The `auth` field of the save body: `null` turns OAuth off, a `null` secret keeps the stored one. */
export function oauthBody(d: OAuthDraft) {
  if (!d.on) return null;
  const clientSecret = d.removeSecret ? '' : d.secret ? d.secret : d.secretStored ? null : undefined;
  return {
    type: 'oauth' as const, ...(d.clientId.trim() ? { clientId: d.clientId.trim() } : {}),
    ...(clientSecret !== undefined ? { clientSecret } : {}), ...(d.scope.trim() ? { scope: d.scope.trim() } : {}),
  };
}

export const OAUTH_BADGE = { not_connected: 'badge-neutral', connected: 'badge-success', reauth_required: 'badge-warning' } as const;

interface Props {
  server: McpServerView | null;
  draft: OAuthDraft;
  onChange: (d: OAuthDraft) => void;
  canManage: boolean;
  /** Unsaved changes: signing in would use the stored settings, not what is on screen. */
  dirty: boolean;
  onDisconnected: () => void;
  /** Field errors of the form: a refusal about the client is shown under Client ID. */
  fields: ReturnType<typeof useFieldErrors>;
  /** The last save dropped the authorization. */
  dropped?: boolean;
}

/** "OAuth sign-in" of a connected MCP server: switch, state, authorize/disconnect; the client settings are secondary. Twin: AccessFormPage. */
export function McpOAuthSection({ server, draft, onChange, canManage, dirty, onDisconnected, fields, dropped }: Props) {
  const { t, i18n } = useTranslation();
  const [redirect, setRedirect] = useState<{ redirectUri: string; publicUrlWarning: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [confirming, setConfirming] = useState(false);
  const patch = (p: Partial<OAuthDraft>) => onChange({ ...draft, ...p });

  useEffect(() => {
    if (!draft.on || redirect) return;
    getMcpOAuthRedirectUri().then(setRedirect).catch(() => { /* only the copy box is missing */ });
  }, [draft.on]);

  const status = server?.oauth?.status ?? 'not_connected';
  const blocked = !server?.auth || dirty;

  async function authorize() {
    setBusy(true); setError(''); setNotice(''); fields.reset();
    try {
      const r = await startMcpOAuth(server!.id);
      window.location.assign(r.authorizationUrl);
    } catch (e) {
      const err = e as ApiError;
      if (err.code === 'mcp_server_oauth_client_required') {
        fields.fromError({ fields: [{ path: 'auth.clientId', message: t('mcpServers.oauth.errors.clientRequired') }] });
      } else if (err.code === 'mcp_server_oauth_discovery_failed') setError(t('mcpServers.oauth.errors.discoveryFailed'));
      else setError(`${t('mcpServers.oauth.errors.startFailed')} ${err.message}`);
      setBusy(false);
    }
  }

  async function disconnect() {
    setConfirming(false); setBusy(true); setError(''); setNotice('');
    try {
      const r = await disconnectMcpOAuth(server!.id);
      if (r.removed && !r.remoteRevoked) setNotice(t('mcpServers.oauth.notRevoked'));
      onDisconnected();
    } catch (e) { setError(e instanceof Error ? e.message : t('mcpServers.errors.saveFailed')); }
    finally { setBusy(false); }
  }

  return (
    <div className="form-section">
      <h3 className="section-title">{t('mcpServers.sections.oauth')}</h3>
      <p className="section-desc">{t('mcpServers.oauth.intro')}</p>
      <Toggle checked={draft.on} onChange={on => patch({ on })} disabled={!canManage} label={t('mcpServers.oauth.use')} />
      {draft.on && (
        <>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 16, overflowWrap: 'anywhere' }}>
            <span className={`badge ${OAUTH_BADGE[status]}`}>{t(`mcpServers.oauth.status.${status}`)}</span>
            {server?.oauth?.connectedAt && (
              <span className="badge-note">
                {t('mcpServers.oauth.authorizedBy', { email: server.oauth.connectedBy, date: new Date(server.oauth.connectedAt).toLocaleString(i18n.language) })}
                {server.oauth.expiresAt && ` · ${t('mcpServers.oauth.expires', { date: new Date(server.oauth.expiresAt).toLocaleString(i18n.language) })}`}
              </span>
            )}
          </div>
          <p className="form-hint">{t('mcpServers.oauth.sharedAccount')}</p>
          {canManage && (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginTop: 8 }}>
              <button type="button" className="btn btn-primary btn-sm" disabled={busy || blocked} onClick={() => void authorize()}>
                <KeyRound size={13} /> {status === 'not_connected' ? t('mcpServers.oauth.authorize') : t('mcpServers.oauth.reauthorize')}
              </button>
              {server?.auth && status !== 'not_connected' && (
                <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => setConfirming(true)}>
                  <Unplug size={13} /> {t('mcpServers.oauth.disconnect')}
                </button>
              )}
              {blocked && <span className="badge-note">{t('mcpServers.oauth.saveFirst')}</span>}
            </div>
          )}
          {redirect?.publicUrlWarning && <div className="notice-warning" role="alert" style={{ marginTop: 12 }}>{t('mcpServers.oauth.publicUrlWarning')}</div>}
          {error && <div className="form-error" role="alert" style={{ marginTop: 12 }}>{error}</div>}
        </>
      )}
      {dropped && <div className="notice-warning" role="status" style={{ marginTop: 12 }}>{t('mcpServers.oauth.dropped')}</div>}
      {notice && <div className="notice-info" role="status" style={{ marginTop: 12 }}>{notice}</div>}
      {draft.on && (
        <AdvancedSettings forceOpen={!!fields.errors['auth.clientId']} testId="oauth-advanced">
          <div className="form-row">
            <div className="form-group">
              <label className="form-label" htmlFor="mcps-oauth-client">{t('mcpServers.oauth.clientId')}</label>
              <input id="mcps-oauth-client" autoFocus={!!fields.errors['auth.clientId']} className="form-input" value={draft.clientId} onChange={e => { fields.clear('auth.clientId'); patch({ clientId: e.target.value }); }} {...fields.invalid('auth.clientId')} />
              {fields.fieldError('auth.clientId')}
              <p className="form-hint">{t('mcpServers.oauth.clientIdHint')}</p>
            </div>
            <div className="form-group">
              <label className="form-label" htmlFor="mcps-oauth-secret">{t('mcpServers.oauth.clientSecret')}</label>
              <input id="mcps-oauth-secret" type="password" autoComplete="new-password" className="form-input" value={draft.secret} disabled={draft.removeSecret}
                placeholder={draft.secretStored ? t('mcpServers.oauth.secretKept') : ''} onChange={e => patch({ secret: e.target.value })} />
              {draft.secretStored && canManage && (
                <label className="form-hint" style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <input type="checkbox" checked={draft.removeSecret} onChange={e => patch({ removeSecret: e.target.checked })} /> {t('mcpServers.oauth.removeSecret')}
                </label>
              )}
            </div>
          </div>
          <div className="form-group">
            <label className="form-label" htmlFor="mcps-oauth-scope">{t('mcpServers.oauth.scope')}</label>
            <input id="mcps-oauth-scope" className="form-input" value={draft.scope} onChange={e => patch({ scope: e.target.value })} />
            <p className="form-hint">{t('mcpServers.oauth.scopeHint')}</p>
          </div>
          {redirect && (
            <div className="form-group">
              <label className="form-label">{t('mcpServers.oauth.redirectUri')}</label>
              <CopyBlock text={redirect.redirectUri} />
              <p className="form-hint">{t('mcpServers.oauth.redirectUriHint')}</p>
            </div>
          )}
        </AdvancedSettings>
      )}
      {confirming && (
        <ConfirmDialog message={t('mcpServers.oauth.confirmDisconnect', { name: server!.label })} confirmLabel={t('mcpServers.oauth.disconnect')}
          onConfirm={() => void disconnect()} onCancel={() => setConfirming(false)} />
      )}
    </div>
  );
}
