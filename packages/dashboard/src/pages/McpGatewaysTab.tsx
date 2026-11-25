import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate } from 'react-router-dom';
import { Plus, Plug, Edit2, Eye, Power, PowerOff, Trash2, ShieldAlert } from 'lucide-react';
import { getMcpGateways, updateMcpGateway, deleteMcpGateway, type McpGatewayView } from '../api';
import { useAuth } from '../AuthContext';
import { ConfirmDialog } from '../components/ConfirmDialog';

export const MCP_GATEWAY_NEW = '/dashboard/mcp/gateways/new';
export const mcpGatewayPage = (id: string) => `/dashboard/mcp/gateways/${encodeURIComponent(id)}`;

/** Tab "Gateways" of the MCP Gateway section: the named endpoints offered to MCP clients. Twin: the Profiles list. */
export function McpGatewaysTab() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { can } = useAuth();
  const canManage = can('mcpgw:manage');
  const [gateways, setGateways] = useState<McpGatewayView[] | null>(null);
  const [error, setError] = useState('');
  const [pendingDelete, setPendingDelete] = useState<McpGatewayView | null>(null);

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
      <div className="toolbar">
        <span className="toolbar-title" style={{ fontWeight: 400, color: 'var(--text-secondary)' }}>{t('mcpGateway.gateways.intro')}</span>
        {canManage
          ? <Link to={MCP_GATEWAY_NEW} className="btn btn-primary"><Plus size={15} /> {t('mcpGateway.gateways.add')}</Link>
          : <span className="badge-note">{t('mcpServers.readOnly')}</span>}
      </div>
      {error && <div className="form-error" role="alert" style={{ marginBottom: 16 }}>{error}</div>}

      {gateways.length === 0 ? (
        <div className="empty-state">
          <Plug size={40} />
          <p>{t('mcpGateway.gateways.empty')}</p>
          {canManage && <Link to={MCP_GATEWAY_NEW} className="btn btn-primary"><Plus size={15} /> {t('mcpGateway.gateways.add')}</Link>}
        </div>
      ) : (
        <div className="table-wrap" style={{ overflowX: 'auto' }}>
          <table style={{ minWidth: 900 }}>
            <thead>
              <tr>
                <th>{t('mcpGateway.columns.name')}</th>
                <th>{t('mcpGateway.columns.endpoint')}</th>
                <th>{t('mcpGateway.columns.access')}</th>
                <th>{t('mcpGateway.columns.state')}</th>
                <th>{t('mcpGateway.columns.exposes')}</th>
                <th>{t('mcpGateway.columns.secrets')}</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {gateways.map(g => (
                <tr key={g.id} style={{ cursor: 'pointer' }} onClick={() => navigate(mcpGatewayPage(g.id))}>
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
                  <td style={{ textAlign: 'end' }} onClick={e => e.stopPropagation()}>
                    <div style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 6, justifyContent: 'flex-end' }}>
                      {canManage ? (
                        <>
                          <Link to={mcpGatewayPage(g.id)} className="btn btn-sm btn-secondary" aria-label={`${t('mcpServers.edit')} ${g.label}`}><Edit2 size={14} /> {t('mcpServers.edit')}</Link>
                          <button type="button" className="btn btn-sm btn-secondary" onClick={() => void toggle(g)} aria-label={`${g.enabled ? t('mcpServers.disable') : t('mcpServers.enable')} ${g.label}`}>
                            {g.enabled ? <PowerOff size={14} /> : <Power size={14} />} {g.enabled ? t('mcpServers.disable') : t('mcpServers.enable')}
                          </button>
                          <button type="button" className="btn btn-sm btn-danger" onClick={() => setPendingDelete(g)} aria-label={`${t('mcpServers.delete')} ${g.label}`}><Trash2 size={14} /> {t('mcpServers.delete')}</button>
                        </>
                      ) : (
                        <Link to={mcpGatewayPage(g.id)} className="btn btn-sm btn-secondary" aria-label={`${t('mcpServers.view')} ${g.label}`}><Eye size={14} /> {t('mcpServers.view')}</Link>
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
        <ConfirmDialog message={t('mcpGateway.gateways.confirmDelete', { name: pendingDelete.label })} confirmLabel={t('mcpServers.delete')}
          onConfirm={() => void remove(pendingDelete)} onCancel={() => setPendingDelete(null)} />
      )}
    </div>
  );
}
