import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate } from 'react-router-dom';
import { Plus, ShieldOff, Plug, Edit2, Eye, Power, PowerOff, Trash2 } from 'lucide-react';
import { getMcpServers, updateMcpServer, deleteMcpServer, type McpServerView } from '../api';
import { useAuth } from '../AuthContext';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { fmtLimit } from '../components/LimitRowsEditor';

export const MCP_SERVER_NEW = '/dashboard/mcp/servers/new';
export const mcpServerPage = (id: string) => `/dashboard/mcp/servers/${encodeURIComponent(id)}`;
const NEW = MCP_SERVER_NEW;
const pageOf = (s: McpServerView) => mcpServerPage(s.id);
const toolsOn = (s: McpServerView) => Object.values(s.tools).filter(c => c.enabled).length;

/** Tab "Connected servers" of the MCP Gateway section: the upstream servers Routerly reaches. Twin: the Profiles list. */
export function McpServersTab() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { can } = useAuth();
  const canRead = can('mcpgw:read');
  const canManage = can('mcpgw:manage');
  const [servers, setServers] = useState<McpServerView[] | null>(null);
  const [error, setError] = useState('');
  const [pendingDelete, setPendingDelete] = useState<McpServerView | null>(null);

  useEffect(() => {
    if (!canRead) return;
    getMcpServers().then(setServers).catch(e => { setServers([]); setError(e instanceof Error ? e.message : t('mcpServers.errors.loadFailed')); });
  }, [canRead]);

  const replace = (s: McpServerView) => setServers(prev => (prev ?? []).map(x => x.id === s.id ? s : x));

  async function toggleEnabled(s: McpServerView) {
    try { replace(await updateMcpServer(s.id, { enabled: !s.enabled })); setError(''); }
    catch (e) { setError(e instanceof Error ? e.message : t('mcpServers.errors.saveFailed')); }
  }

  async function remove(s: McpServerView) {
    setPendingDelete(null);
    try { await deleteMcpServer(s.id); setServers(prev => (prev ?? []).filter(x => x.id !== s.id)); setError(''); }
    catch (e) { setError(e instanceof Error ? e.message : t('mcpServers.errors.deleteFailed')); }
  }

  if (!canRead) return <div className="empty-state"><ShieldOff size={40} /><p>{t('mcpServers.noPermission')}</p></div>;
  if (servers === null) return <div className="loading-center"><div className="spinner" /></div>;

  return (
    <div>
      <div className="toolbar">
        <span className="toolbar-title" style={{ fontWeight: 400, color: 'var(--text-secondary)' }}>{t('mcpServers.intro')}</span>
        {canManage
          ? <Link to={NEW} className="btn btn-primary"><Plus size={15} /> {t('mcpServers.add')}</Link>
          : <span className="badge-note">{t('mcpServers.readOnly')}</span>}
      </div>
      {error && <div className="form-error" role="alert" style={{ marginBottom: 16 }}>{error}</div>}

      {servers.length === 0 ? (
        <div className="empty-state">
          <Plug size={40} />
          <p>{t('mcpServers.empty')}</p>
          {canManage && <Link to={NEW} className="btn btn-primary"><Plus size={15} /> {t('mcpServers.add')}</Link>}
        </div>
      ) : (
        <div className="table-wrap" style={{ overflowX: 'auto' }}>
          <table style={{ minWidth: 900 }}>
            <thead>
              <tr>
                <th>{t('mcpServers.columns.name')}</th>
                <th>{t('mcpServers.columns.url')}</th>
                <th>{t('mcpServers.columns.state')}</th>
                <th>{t('mcpServers.columns.tools')}</th>
                <th>{t('mcpServers.columns.security')}</th>
                <th>{t('mcpServers.columns.limit')}</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {servers.map(s => (
                <tr key={s.id} style={{ cursor: 'pointer' }} onClick={() => navigate(pageOf(s))}>
                  <td style={{ maxWidth: 220, overflowWrap: 'anywhere' }}>
                    <div>{s.label}</div>
                    <code style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{s.id}</code>
                    {s.catalogId && <div className="badge-note">{t('mcpServers.fromCatalog', { name: s.catalogId })}</div>}
                  </td>
                  <td style={{ maxWidth: 280, overflowWrap: 'anywhere', fontFamily: 'var(--font-mono)', fontSize: '0.78rem' }} title={s.url}>{s.url}</td>
                  <td><span className={`badge ${s.enabled ? 'badge-success' : 'badge-neutral'}`}>{s.enabled ? t('mcpServers.state.enabled') : t('mcpServers.state.disabled')}</span></td>
                  <td>{s.discovered
                    ? t('mcpServers.toolsOn', { on: toolsOn(s), total: s.discovered.tools.length })
                    : <span className="badge-note">{t('mcpServers.notDiscovered')}</span>}</td>
                  <td>{s.securityProfileId ? <span className="badge badge-neutral">{s.securityProfileId}</span> : <span className="badge-note">{t('mcpServers.noProfile')}</span>}</td>
                  <td>{s.limits?.length ? s.limits.map(l => fmtLimit(t, l)).join(', ') : <span className="badge-note">{t('mcpServers.noLimit')}</span>}</td>
                  <td style={{ textAlign: 'end' }} onClick={e => e.stopPropagation()}>
                    <div style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 6, justifyContent: 'flex-end' }}>
                      {canManage ? (
                        <>
                          <Link to={pageOf(s)} className="btn btn-sm btn-secondary" aria-label={`${t('mcpServers.edit')} ${s.label}`}><Edit2 size={14} /> {t('mcpServers.edit')}</Link>
                          <button type="button" className="btn btn-sm btn-secondary" onClick={() => void toggleEnabled(s)} aria-label={`${s.enabled ? t('mcpServers.disable') : t('mcpServers.enable')} ${s.label}`}>
                            {s.enabled ? <PowerOff size={14} /> : <Power size={14} />} {s.enabled ? t('mcpServers.disable') : t('mcpServers.enable')}
                          </button>
                          <button type="button" className="btn btn-sm btn-danger" onClick={() => setPendingDelete(s)} aria-label={`${t('mcpServers.delete')} ${s.label}`}><Trash2 size={14} /> {t('mcpServers.delete')}</button>
                        </>
                      ) : (
                        <Link to={pageOf(s)} className="btn btn-sm btn-secondary" aria-label={`${t('mcpServers.view')} ${s.label}`}><Eye size={14} /> {t('mcpServers.view')}</Link>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {pendingDelete && (
        <ConfirmDialog message={t('mcpServers.confirmDelete', { name: pendingDelete.label })} confirmLabel={t('mcpServers.delete')}
          onConfirm={() => void remove(pendingDelete)} onCancel={() => setPendingDelete(null)} />
      )}
    </div>
  );
}
