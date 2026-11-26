import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';

const ERRORS = ['state_invalid', 'access_denied', 'forbidden', 'server_not_found', 'exchange_failed'];

/** Result of an MCP OAuth sign-in (`?oauth=connected` / `?oauth_error=<code>`), shown once and removed from the address. */
export function McpOAuthReturnNotice() {
  const { t } = useTranslation();
  const [params, setParams] = useSearchParams();
  const [result] = useState(() => ({ ok: params.get('oauth') === 'connected', error: params.get('oauth_error') }));

  useEffect(() => {
    if (!params.has('oauth') && !params.has('oauth_error')) return;
    const next = new URLSearchParams(params);
    next.delete('oauth');
    next.delete('oauth_error');
    setParams(next, { replace: true });
  }, [params]);

  if (result.ok) return <div className="notice-info" role="status" style={{ marginBottom: 16, maxWidth: 800 }}>{t('mcpServers.oauth.connected')}</div>;
  if (!result.error) return null;
  const code = ERRORS.includes(result.error) ? result.error : 'exchange_failed';
  return <div className="form-error" role="alert" style={{ marginBottom: 16, maxWidth: 800 }}>{t(`mcpServers.oauth.errors.${code}`)}</div>;
}
