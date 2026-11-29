import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Search, Plus, Plug, Edit2, Eye, Power, PowerOff, Trash2, ShieldAlert } from 'lucide-react';
import { getMcpGateways, updateMcpGateway, deleteMcpGateway, type McpGatewayView } from '../api';
import { useAuth } from '../AuthContext';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { RowAction } from '../components/RowAction';
import { EmptyState } from '../components/EmptyState';
import { useRowLink } from '../hooks/useRowLink';
import { useListTable } from '../hooks/useListTable';
import { TableSearch } from '../components/TableSearch';
import { SortableTh } from '../components/SortableTh';
import { Pagination } from '../components/Pagination';

export const MCP_GATEWAY_NEW = '/dashboard/mcp/gateways/new';
export const mcpGatewayPage = (id: string) => `/dashboard/mcp/gateways/${encodeURIComponent(id)}`;

/** Tab "Server" of the MCP Gateway section: the named endpoints offered to MCP clients. Twin: the Connections list of Providers. */
export function McpGatewaysTab() {
  const { t } = useTranslation();
  const rowLink = useRowLink();
  const { can } = useAuth();
  const canManage = can('mcpgw:manage');
  const [gateways, setGateways] = useState<McpGatewayView[] | null>(null);
  const [error, setError] = useState('');
  const [pendingDelete, setPendingDelete] = useState<McpGatewayView | null>(null);

  const list = useListTable(gateways ?? [], g => g.label, g => `${g.label} ${g.id} ${g.endpoint}`);

  useEffect(() => {
    getMcpGateways().then(setGateways).catch(e => { setGateways([]); setError(e instanceof Error ? e.message : t('mcpGateway.errors.loadFailed')); });
  }, []);

  async function toggle(g: McpGatewayView) {
    try {
      const next = await updateMcpGateway(g.id, { enabled: !g.enabled });
      setGateways(prev => (prev ?? []).map(x => x.id === g.id ? next : x)); setError('');
    } catch (e) { setError(e instanceof Error ? e.message : t('mcpGateway.errors.saveFailed')); }
  }

  async function remove(g: McpGatewayView) {
    setPendingDelete(null);
    try { await deleteMcpGateway(g.id); setGateways(prev => (prev ?? []).filter(x => x.id !== g.id)); setError(''); }
    catch (e) { setError(e instanceof Error ? e.message : t('mcpGateway.errors.deleteFailed')); }
  }

  if (gateways === null) return <div className="loading-center"><div className="spinner" /></div>;
  const tools = (g: McpGatewayView) => Object.values(g.exposes).reduce((n, list) => n + list.length, 0);

  return (
    <div>
      <p style={{ color: 'var(--text-secondary)', margin: '0 0 16px' }}>{t('mcpGateway.gateways.intro')}</p>
      {error && <div className="form-error" role="alert" style={{ marginBottom: 16 }}>{error}</div>}
      <div className="toolbar">
        <span className="toolbar-title">{t('mcpGateway.tabs.gateways')} ({gateways.length})</span>
        <div className="toolbar-actions">
          <TableSearch value={list.search} onChange={list.setSearch} label={t('common.search')} clearLabel={t('connections.tree.searchClear')} />
          {canManage
            ? <Link to={MCP_GATEWAY_NEW} className="btn btn-primary"><Plus size={16} /> {t('mcpGateway.gateways.add')}</Link>
            : <span className="badge-note">{t('mcpServers.readOnly')}</span>}
        </div>
      </div>

      {gateways.length === 0 ? (
        <EmptyState icon={<Plug size={40} />} title={t('mcpGateway.gateways.empty')} actions={canManage ? <Link to={MCP_GATEWAY_NEW} className="btn btn-primary"><Plus size={15} /> {t('mcpGateway.gateways.add')}</Link> : undefined} />
      ) : list.found === 0 ? (
        <div className="empty-state"><Search size={40} /><p>{t('common.noResults')}</p></div>
      ) : (
        <>
        <div className="table-wrap" style={{ overflowX: 'auto' }}>
          <table className="table-compact">
            <thead>
              <tr>
                <SortableTh label={t('mcpGateway.columns.name')} active dir={list.dir} onSort={list.toggleSort} />
                <th>{t('mcpGateway.columns.endpoint')}</th>
                <th>{t('mcpGateway.columns.access')}</th>
                <th>{t('mcpGateway.columns.state')}</th>
                <th>{t('mcpGateway.columns.exposes')}</th>
                <th>{t('mcpGateway.columns.secrets')}</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {list.rows.map(g => (
                <tr key={g.id} {...rowLink(mcpGatewayPage(g.id))}>
                  <td style={{ maxWidth: 220, overflowWrap: 'anywhere' }}>
                    <div>{g.label}</div>
                    <code style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{g.id}</code>
                  </td>
                  <td style={{ maxWidth: 280, overflowWrap: 'anywhere', fontFamily: 'var(--font-mono)', fontSize: '0.78rem' }}>/mcp/gateways/{g.id}</td>
                  <td>{g.access === 'open'
                    ? <span className="badge badge-warning"><ShieldAlert size={12} /> {t('mcpGateway.access.open')}</span>
                    : <span className="badge badge-neutral">{t('mcpGateway.access.secrets')}</span>}</td>
                  <td><span className={`badge ${g.enabled ? 'badge-success' : 'badge-neutral'}`}>{g.enabled ? t('mcpServers.state.enabled') : t('mcpServers.state.disabled')}</span></td>
                  <td>{t('mcpGateway.gateways.exposesCount', { tools: tools(g), servers: Object.keys(g.exposes).length })}</td>
                  <td>{g.access === 'open' ? <span className="badge-note">{t('mcpGateway.gateways.noSecretsNeeded')}</span> : g.secrets.length}</td>
                  <td className="cell-actions" onClick={e => e.stopPropagation()}>
                    {canManage ? (
                      <>
                        <RowAction to={mcpGatewayPage(g.id)} label={t('mcpServers.edit')} name={`${t('mcpServers.edit')} ${g.label}`} icon={<Edit2 size={14} />} />
                        <RowAction onClick={() => void toggle(g)} label={g.enabled ? t('mcpServers.disable') : t('mcpServers.enable')} name={`${g.enabled ? t('mcpServers.disable') : t('mcpServers.enable')} ${g.label}`} icon={g.enabled ? <PowerOff size={14} /> : <Power size={14} />} />
                        <RowAction danger onClick={() => setPendingDelete(g)} label={t('mcpServers.delete')} name={`${t('mcpServers.delete')} ${g.label}`} icon={<Trash2 size={14} />} />
                      </>
                    ) : (
                      <RowAction to={mcpGatewayPage(g.id)} label={t('mcpServers.view')} name={`${t('mcpServers.view')} ${g.label}`} icon={<Eye size={14} />} />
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
        <ConfirmDialog message={t('mcpGateway.gateways.confirmDelete', { name: pendingDelete.label })} confirmLabel={t('mcpServers.delete')}
          onConfirm={() => void remove(pendingDelete)} onCancel={() => setPendingDelete(null)} />
      )}
    </div>
  );
}
