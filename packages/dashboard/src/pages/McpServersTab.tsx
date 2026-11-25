import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Plus, ShieldOff, Plug, Edit2, Eye, Power, PowerOff, Trash2 } from 'lucide-react';
import { getMcpServers, updateMcpServer, deleteMcpServer, type McpServerView } from '../api';
import { useAuth } from '../AuthContext';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { RowAction } from '../components/RowAction';
import { EmptyState } from '../components/EmptyState';
import { useRowLink } from '../hooks/useRowLink';
import { fmtLimit } from '../components/LimitRowsEditor';

export const MCP_SERVER_NEW = '/dashboard/mcp/servers/new';
export const mcpServerPage = (id: string) => `/dashboard/mcp/servers/${encodeURIComponent(id)}`;
const NEW = MCP_SERVER_NEW;
const pageOf = (s: McpServerView) => mcpServerPage(s.id);
const toolsOn = (s: McpServerView) => Object.values(s.tools).filter(c => c.enabled).length;

/** Tab "Connected servers" of the MCP Gateway section: the upstream servers Routerly reaches. Twin: the Profiles list. */
export function McpServersTab() {
  const { t } = useTranslation();
  const rowLink = useRowLink();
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
        <span className="toolbar-title" style={{ fontWeight: 400, color: 'var(--text-secondary)' }}>{t('mcpServers.introServers')}</span>
        {canManage
          ? <Link to={NEW} className="btn btn-primary"><Plus size={15} /> {t('mcpServers.add')}</Link>
          : <span className="badge-note">{t('mcpServers.readOnly')}</span>}
      </div>
      {error && <div className="form-error" role="alert" style={{ marginBottom: 16 }}>{error}</div>}

      {servers.length === 0 ? (
        <EmptyState icon={<Plug size={40} />} title={t('mcpServers.empty')} actions={canManage ? <Link to={NEW} className="btn btn-primary"><Plus size={15} /> {t('mcpServers.add')}</Link> : undefined} />
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>{t('mcpServers.columns.name')}</th>
                <th>{t('mcpServers.columns.address')}</th>
                <th>{t('mcpServers.columns.state')}</th>
                <th>{t('mcpServers.columns.tools')}</th>
                <th>{t('mcpServers.columns.security')}</th>
                <th>{t('mcpServers.columns.limit')}</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {servers.map(s => (
                <tr key={s.id} {...rowLink(pageOf(s))}>
                  <td style={{ maxWidth: 220, overflowWrap: 'anywhere' }}>
                    <div>{s.label}</div>
                    <code style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{s.id}</code>
                    {s.catalogId && <div className="badge-note">{t('mcpServers.fromCatalog', { name: s.catalogId })}</div>}
                  </td>
                  {s.stdio ? (
                    <td style={{ maxWidth: 280, overflowWrap: 'anywhere' }}>
                      <span className="badge badge-neutral">{t('mcpServers.state.local')}</span> <span>{s.stdio.command?.label ?? s.stdio.commandId}</span>
                      {s.stdio.commandMissing && <div><span className="badge badge-warning">{t('mcpServers.state.commandMissing')}</span></div>}
                      {s.stdio.command?.warnings.includes('exposes_routerly_home') && <div><span className="badge badge-warning">{t('mcpServers.state.exposesHome')}</span></div>}
                    </td>
                  ) : (
                    <td style={{ maxWidth: 280, overflowWrap: 'anywhere', fontFamily: 'var(--font-mono)', fontSize: '0.78rem' }} title={s.url}>{s.url}</td>
                  )}
                  <td><span className={`badge ${s.enabled ? 'badge-success' : 'badge-neutral'}`}>{s.enabled ? t('mcpServers.state.enabled') : t('mcpServers.state.disabled')}</span></td>
                  <td>{s.discovered
                    ? t('mcpServers.toolsOn', { on: toolsOn(s), total: s.discovered.tools.length })
                    : <span className="badge-note">{t('mcpServers.notDiscovered')}</span>}</td>
                  <td>{s.securityProfileId ? <span className="badge badge-neutral">{s.securityProfileId}</span> : <span className="badge-note">{t('mcpServers.noProfile')}</span>}</td>
                  <td>{s.limits?.length ? s.limits.map(l => fmtLimit(t, l)).join(', ') : <span className="badge-note">{t('mcpServers.noLimit')}</span>}</td>
                  <td className="cell-actions" onClick={e => e.stopPropagation()}>
                    {canManage ? (
                      <>
                        <RowAction to={pageOf(s)} label={t('mcpServers.edit')} name={`${t('mcpServers.edit')} ${s.label}`} icon={<Edit2 size={14} />} />
                        <RowAction onClick={() => void toggleEnabled(s)} label={s.enabled ? t('mcpServers.disable') : t('mcpServers.enable')} name={`${s.enabled ? t('mcpServers.disable') : t('mcpServers.enable')} ${s.label}`} icon={s.enabled ? <PowerOff size={14} /> : <Power size={14} />} />
                        <RowAction danger onClick={() => setPendingDelete(s)} label={t('mcpServers.delete')} name={`${t('mcpServers.delete')} ${s.label}`} icon={<Trash2 size={14} />} />
                      </>
                    ) : (
                      <RowAction to={pageOf(s)} label={t('mcpServers.view')} name={`${t('mcpServers.view')} ${s.label}`} icon={<Eye size={14} />} />
                    )}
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
