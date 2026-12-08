import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { Plus, Trash2, Key, Wrench, AlertTriangle } from 'lucide-react';
import {
  getMyAccessTokens, getMyMcpTools, deleteMyAccessToken,
  type AccessTokenRow, type ApiError, type McpToolRow,
} from '../api';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { CopyBlock } from '../components/CopyBlock';
import { McpClientGuide } from '../components/McpClientGuide';
import { SearchableSelect } from '../components/SearchableSelect';
import { useGatewayUrl } from '../hooks/useGatewayUrl';
import { PLACEHOLDER_MCP_TOKEN } from './connectShared';
import { permissionLabels } from '../utils/permissionLabels';
import { tokenExpiryState } from '../utils/tokenStatus';

const SECTION_TITLE: React.CSSProperties = {
  fontSize: '0.8rem', textTransform: 'uppercase', letterSpacing: '0.05em',
  color: 'var(--text-muted)', marginBottom: 14,
};

function fmtDate(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

/**
 * Personal access tokens (management API and MCP) of the signed-in user, plus
 * the MCP tools they expose and how to connect a client. A token acts as its
 * owner, so the tab needs no permission of its own: the tool list is already
 * filtered server-side. Tokens close to expiry (or expired) are flagged in text.
 */
export function ProfileTokensTab() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [tokens, setTokens] = useState<AccessTokenRow[]>([]);
  const [tools, setTools] = useState<McpToolRow[]>([]);
  /** MCP token whose effective tool list is shown; '' = every tool of the user's role. */
  const [toolsFor, setToolsFor] = useState('');
  const [tokenTools, setTokenTools] = useState<{ id: string; rows?: McpToolRow[]; error?: string } | null>(null);
  const gatewayUrl = useGatewayUrl();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmState, setConfirmState] = useState<{ message: string; onConfirm: () => void } | null>(null);

  useEffect(() => { void load(); }, []);

  useEffect(() => {
    if (!toolsFor) return;
    let live = true;
    setTokenTools({ id: toolsFor });
    getMyMcpTools(toolsFor)
      .then(rows => { if (live) setTokenTools({ id: toolsFor, rows }); })
      .catch((e: unknown) => {
        if (!live) return;
        const expired = (e as ApiError | undefined)?.code === 'token_expired';
        setTokenTools({ id: toolsFor, error: expired ? t('profile.mcp.tools.tokenExpired') : e instanceof Error ? e.message : t('profile.mcp.tools.loadFailed') });
      });
    return () => { live = false; };
  }, [toolsFor, t]);

  async function load() {
    setLoading(true);
    setError('');
    try {
      const [tk, tl] = await Promise.all([getMyAccessTokens(), getMyMcpTools()]);
      setTokens(tk);
      setTools(tl);
    } catch (e) {
      setError(e instanceof Error ? e.message : t('profile.tokens.errors.loadFailed'));
    } finally {
      setLoading(false);
    }
  }

  function handleRevoke(token: AccessTokenRow) {
    setConfirmState({
      message: t('profile.tokens.revokeConfirm', { name: token.name }),
      onConfirm: async () => {
        setConfirmState(null);
        setError('');
        setBusy(true);
        try {
          await deleteMyAccessToken(token.id);
          setTokens(prev => prev.filter(t => t.id !== token.id));
          setToolsFor(prev => (prev === token.id ? '' : prev));
        } catch (e) {
          setError(e instanceof Error ? e.message : t('profile.tokens.errors.revokeFailed'));
        } finally {
          setBusy(false);
        }
      },
    });
  }

  const labels = permissionLabels(t) as Record<string, string>;
  const attention = tokens.filter(x => ['soon', 'expired'].includes(tokenExpiryState(x.expiresAt)));

  const mcpTokens = tokens.filter(x => x.audience === 'mcp');
  // The answer for a previous selection is never shown under the current one.
  const selection = toolsFor ? (tokenTools?.id === toolsFor ? tokenTools : { id: toolsFor }) : null;
  const shownTools = selection ? selection.rows : tools;

  if (loading) return <div className="loading-center"><div className="spinner" /></div>;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 32, maxWidth: 1100 }}>
      {error && <div className="form-error">{error}</div>}

      {/* ── Tokens ────────────────────────────────────────────────────────── */}
      <section>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 }}>
          <h3 style={{ ...SECTION_TITLE, marginBottom: 0 }}>{t('profile.tokens.heading')}</h3>
          <button className="btn btn-primary" onClick={() => navigate('/dashboard/profile/tokens/new')} disabled={busy}>
            <Plus size={16} /> {t('profile.tokens.newToken')}
          </button>
        </div>

        <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginTop: 0, marginBottom: 16 }}>
          {t('profile.tokens.description')}
        </p>

        {attention.length > 0 && (
          <div className="notice-warning" role="status" style={{ marginBottom: 16 }}>
            <AlertTriangle size={16} style={{ flexShrink: 0 }} />
            <span>{t('profile.tokens.attention', { count: attention.length, names: attention.map(x => x.name).join(', ') })}</span>
          </div>
        )}

        {tokens.length === 0 ? (
          <div className="empty-state">
            <Key size={36} />
            <p>{t('profile.tokens.empty')}</p>
          </div>
        ) : (
          <div className="table-wrap" style={{ overflowX: 'auto' }}>
            <table style={{ minWidth: 820 }}>
              <thead>
                <tr>
                  <th>{t('profile.tokens.table.name')}</th>
                  <th>{t('profile.tokens.table.use')}</th>
                  <th>{t('profile.tokens.table.scope')}</th>
                  <th>{t('profile.tokens.table.created')}</th>
                  <th>{t('profile.tokens.table.lastUsed')}</th>
                  <th>{t('profile.tokens.table.expires')}</th>
                  <th><span className="sr-only">{t('profile.tokens.table.actions')}</span></th>
                </tr>
              </thead>
              <tbody>
                {tokens.map(token => {
                  const state = tokenExpiryState(token.expiresAt);
                  return (
                    <tr key={token.id}>
                      <td>
                        <div style={{ fontSize: '0.9rem', fontWeight: 500 }}>{token.name}</div>
                        <span className="mono" style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                          {token.tokenSnippet}<span style={{ opacity: 0.5 }}>••••••••</span>
                        </span>
                      </td>
                      <td><span className="badge">{t(`profile.tokens.use.${token.audience}`)}</span></td>
                      <td>
                        {token.permissions ? (
                          <span style={{ fontSize: '0.8rem' }} title={token.permissions.map(p => labels[p] ?? p).join('\n')}>
                            {t('profile.tokens.scopeCount', { count: token.permissions.length })}
                          </span>
                        ) : (
                          <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                            {t(token.audience === 'mcp' ? 'profile.tokens.scopeAllReadOnly' : 'profile.tokens.scopeAll')}
                            {token.legacyWriteTools?.includes('create_router_token') && (
                              <span style={{ display: 'block' }}>{t('profile.tokens.legacyRouterTokens')}</span>
                            )}
                          </span>
                        )}
                      </td>
                      <td>{fmtDate(token.createdAt)}</td>
                      <td>{token.lastUsedAt ? fmtDate(token.lastUsedAt) : <span style={{ color: 'var(--text-muted)' }}>{t('profile.tokens.neverUsed')}</span>}</td>
                      <td>
                        {token.expiresAt ? fmtDate(token.expiresAt) : <span style={{ color: 'var(--text-muted)' }}>{t('profile.tokens.noExpiry')}</span>}
                        {state === 'expired' && <span className="badge badge-error" style={{ marginInlineStart: 6 }}>{t('profile.tokens.expired')}</span>}
                        {state === 'soon' && (
                          <span className="badge badge-warning" style={{ marginInlineStart: 6, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                            <AlertTriangle size={12} /> {t('profile.tokens.expiringSoon')}
                          </span>
                        )}
                      </td>
                      <td style={{ textAlign: 'end' }}>
                        <button className="btn-icon danger" onClick={() => handleRevoke(token)} disabled={busy}
                          title={t('profile.tokens.revokeTitle')} aria-label={t('profile.tokens.revokeLabel', { name: token.name })}>
                          <Trash2 size={16} />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* ── Tools ─────────────────────────────────────────────────────────── */}
      <section>
        <h3 style={SECTION_TITLE}>{t('profile.mcp.tools.heading')}</h3>
        {mcpTokens.length > 0 && (
          <div className="form-group" style={{ marginBottom: 14, maxWidth: 320 }}>
            <label className="form-label" id="mcp-tools-for">{t('profile.mcp.tools.forLabel')}</label>
            <SearchableSelect
              aria-labelledby="mcp-tools-for"
              options={mcpTokens.map(x => ({ value: x.id, label: x.name }))}
              value={toolsFor}
              onChange={setToolsFor}
              placeholder={t('profile.mcp.tools.forPlaceholder')}
              clearable
            />
          </div>
        )}
        {selection?.error ? (
          <div className="form-error" role="alert">{selection.error}</div>
        ) : shownTools === undefined ? (
          <div className="loading-center"><div className="spinner" /></div>
        ) : shownTools.length === 0 ? (
          <div className="empty-state">
            <Wrench size={36} />
            <p>{t(selection ? 'profile.mcp.tools.emptyToken' : 'profile.mcp.tools.empty')}</p>
          </div>
        ) : (
          <div className="table-wrap" style={{ overflowX: 'auto' }}>
            <table style={{ minWidth: 720 }}>
              <thead>
                <tr>
                  <th>{t('profile.mcp.tools.table.name')}</th>
                  <th>{t('profile.mcp.tools.table.scope')}</th>
                  <th>{t('profile.mcp.tools.table.description')}</th>
                  <th>{t('profile.mcp.tools.table.sourceModule')}</th>
                  <th>{t('profile.mcp.tools.table.permission')}</th>
                  {!selection && <th>{t('profile.mcp.tools.table.availableTo')}</th>}
                </tr>
              </thead>
              <tbody>
                {shownTools.map(tool => (
                  <tr key={tool.name}>
                    <td><span className="mono" style={{ fontSize: '0.82rem' }}>{tool.name}</span></td>
                    <td><span className={`badge badge-${tool.scope === 'write' ? 'warning' : 'success'}`}>{tool.scope}</span></td>
                    <td><span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>{tool.description}</span></td>
                    <td><span className="mono" style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{tool.sourceModule}</span></td>
                    <td><span className="mono" style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{tool.permission}</span></td>
                    {!selection && <td><span style={{ fontSize: '0.8rem' }}>{t(`profile.mcp.tools.access.${tool.access}`)}</span></td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* ── Connection instructions ───────────────────────────────────────── */}
      <section>
        <h3 style={SECTION_TITLE}>{t('profile.mcp.connect.heading')}</h3>
        <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginTop: 0, marginBottom: 16 }}>
          {t('profile.mcp.connect.descriptionPre')} <span className="mono">{PLACEHOLDER_MCP_TOKEN}</span> {t('profile.mcp.connect.descriptionPost')}
        </p>

        <McpClientGuide token={PLACEHOLDER_MCP_TOKEN} />

        <div style={{ marginTop: 24 }}>
          <div style={{ fontSize: '0.9rem', fontWeight: 600, marginBottom: 6 }}>{t('profile.mcp.connect.otherClient')}</div>
          <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginTop: 0, marginBottom: 10 }}>
            {t('profile.mcp.connect.httpInstructionsPre')}{' '}
            <span className="mono">Authorization: Bearer &lt;your MCP token&gt;</span>
            {t('profile.mcp.connect.httpInstructionsPost')}
          </p>
          {gatewayUrl === null
            ? <div className="spinner" />
            : <CopyBlock text={`${gatewayUrl}/mcp`} />}
          <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginTop: 12, marginBottom: 10 }}>
            {t('profile.mcp.connect.stdioInstructionsPre')}{' '}
            <span className="mono">ROUTERLY_MCP_STDIO=1</span> {t('profile.mcp.connect.stdioInstructionsAnd')}{' '}
            <span className="mono">ROUTERLY_MCP_TOKEN=&lt;your MCP token&gt;</span> {t('profile.mcp.connect.stdioInstructionsPost')}
          </p>
          <CopyBlock text="routerly mcp serve" />
        </div>
      </section>

      {confirmState && (
        <ConfirmDialog
          message={confirmState.message}
          onConfirm={confirmState.onConfirm}
          onCancel={() => setConfirmState(null)}
        />
      )}
    </div>
  );
}
