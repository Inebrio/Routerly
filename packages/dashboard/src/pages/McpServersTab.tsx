import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Search, Plus, ShieldOff, Plug, Edit2, Eye, Power, PowerOff, Trash2 } from 'lucide-react';
import { getMcpServers, updateMcpServer, deleteMcpServer, type McpServerView } from '../api';
import { useAuth } from '../AuthContext';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { RowAction } from '../components/RowAction';
import { EmptyState } from '../components/EmptyState';
import { useRowLink } from '../hooks/useRowLink';
import { OAUTH_BADGE } from '../components/McpOAuthSection';
import { McpOAuthReturnNotice } from '../components/McpOAuthReturnNotice';
import { useListTable } from '../hooks/useListTable';
import { TableSearch } from '../components/TableSearch';
import { SortableTh } from '../components/SortableTh';
import { Pagination } from '../components/Pagination';

export const MCP_SERVER_NEW = '/dashboard/mcp/servers/new';
export const mcpServerPage = (id: string) => `/dashboard/mcp/servers/${encodeURIComponent(id)}`;
const NEW = MCP_SERVER_NEW;
const pageOf = (s: McpServerView) => mcpServerPage(s.id);
const addressOf = (s: McpServerView) => (s.stdio ? [s.stdio.command, ...s.stdio.args].join(' ') : s.url ?? '');
const toolsOn = (s: McpServerView) => Object.values(s.tools).filter(c => c.enabled).length;

/** Tab "Connections" of the MCP Gateway section: the upstream servers Routerly reaches. Twin: the Connections list of Providers. */
export function McpServersTab() {
  const { t } = useTranslation();
  const rowLink = useRowLink();
  const { can } = useAuth();
  const canRead = can('mcpgw:read');
  const canManage = can('mcpgw:manage');
  const [servers, setServers] = useState<McpServerView[] | null>(null);
  const [error, setError] = useState('');
  const [pendingDelete, setPendingDelete] = useState<McpServerView | null>(null);

  const list = useListTable(servers ?? [], s => s.label, s => `${s.label} ${s.id} ${addressOf(s)}`);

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
      <p style={{ color: 'var(--text-secondary)', margin: '0 0 16px' }}>{t('mcpServers.intro')}</p>
      <McpOAuthReturnNotice />
      {error && <div className="form-error" role="alert" style={{ marginBottom: 16 }}>{error}</div>}
      <div className="toolbar">
        <span className="toolbar-title">{t('mcpGateway.tabs.servers')} ({servers.length})</span>
        <div className="toolbar-actions">
          <TableSearch value={list.search} onChange={list.setSearch} label={t('common.search')} clearLabel={t('connections.tree.searchClear')} />
          {canManage
            ? <Link to={NEW} className="btn btn-primary"><Plus size={16} /> {t('mcpServers.add')}</Link>
            : <span className="badge-note">{t('mcpServers.readOnly')}</span>}
        </div>
      </div>

      {servers.length === 0 ? (
        <EmptyState icon={<Plug size={40} />} title={t('mcpServers.empty')} actions={canManage ? <Link to={NEW} className="btn btn-primary"><Plus size={15} /> {t('mcpServers.add')}</Link> : undefined} />
      ) : list.found === 0 ? (
        <div className="empty-state"><Search size={40} /><p>{t('common.noResults')}</p></div>
      ) : (
        <>
        <div className="table-wrap" style={{ overflowX: 'auto' }}>
          <table className="table-compact">
            <thead>
              <tr>
                <SortableTh label={t('mcpServers.columns.name')} active dir={list.dir} onSort={list.toggleSort} />
                <th>{t('mcpServers.columns.address')}</th>
                <th>{t('mcpServers.columns.state')}</th>
                <th>{t('mcpServers.columns.tools')}</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {list.rows.map(s => (
                <tr key={s.id} {...rowLink(pageOf(s))}>
                  <td style={{ maxWidth: 220, overflowWrap: 'anywhere' }}>
                    <div>{s.label}</div>
                    <code style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{s.id}</code>
                    {s.catalogId && <div className="badge-note">{t('mcpServers.fromCatalog', { name: s.catalogId })}</div>}
                  </td>
                  <td style={{ maxWidth: 280, overflowWrap: 'anywhere', fontFamily: 'var(--font-mono)', fontSize: '0.78rem' }} title={addressOf(s)}>
                    {s.stdio && <span className="badge badge-neutral" style={{ marginInlineEnd: 6 }}>{t('mcpServers.state.local')}</span>}
                    <span dir="ltr">{addressOf(s)}</span>
                  </td>
                  <td>
                    <span className={`badge ${s.enabled ? 'badge-success' : 'badge-neutral'}`}>{s.enabled ? t('mcpServers.state.enabled') : t('mcpServers.state.disabled')}</span>
                    {s.oauth && <div style={{ marginTop: 4 }}><span className={`badge ${OAUTH_BADGE[s.oauth.status]}`}>OAuth: {t(`mcpServers.oauth.status.${s.oauth.status}`)}</span></div>}
                  </td>
                  <td>{s.discovered
                    ? t('mcpServers.toolsOn', { on: toolsOn(s), total: s.discovered.tools.length })
                    : <span className="badge-note">{t('mcpServers.notDiscovered')}</span>}</td>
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
        <Pagination page={list.page} totalPages={list.totalPages} onPage={list.setPage} />
        </>
      )}

      {pendingDelete && (
        <ConfirmDialog message={t('mcpServers.confirmDelete', { name: pendingDelete.label })} confirmLabel={t('mcpServers.delete')}
          onConfirm={() => void remove(pendingDelete)} onCancel={() => setPendingDelete(null)} />
      )}
    </div>
  );
}
