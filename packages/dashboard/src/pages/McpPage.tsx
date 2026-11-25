import { useTranslation } from 'react-i18next';
import { useSearchParams, Navigate, Outlet } from 'react-router-dom';
import { useAuth } from '../AuthContext';
import { PageTabs } from '../components/PageTabs';
import { McpGatewaysTab } from './McpGatewaysTab';
import { McpServersTab } from './McpServersTab';

/** The whole MCP Gateway area is for whoever holds `mcpgw:read`; everyone else is sent home (no dead link in the menu either). */
export function McpGuard() {
  const { can } = useAuth();
  return can('mcpgw:read') ? <Outlet /> : <Navigate to="/dashboard/overview" replace />;
}

/**
 * MCP Gateway section (`/dashboard/mcp`): gateways (endpoints offered to clients) and the connected
 * servers (the MCP servers Routerly reaches). Two tabs, like Profiles; detail and creation have pages of their own.
 */
export function McpPage() {
  const { t } = useTranslation();
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab') === 'servers' ? 'servers' : 'gateways';
  return (
    <>
      <div className="page-header" style={{ paddingBottom: 0 }}>
        <h1>{t('mcpGateway.title')}</h1>
        <p>{t('mcpGateway.subtitle')}</p>
        <PageTabs active={tab} onChange={id => setParams(id === 'servers' ? { tab: 'servers' } : {}, { replace: true })}
          tabs={[{ id: 'gateways', label: t('mcpGateway.tabs.gateways') }, { id: 'servers', label: t('mcpGateway.tabs.servers') }]} />
      </div>
      <div className="page-body" style={{ paddingTop: 24 }}>
        {tab === 'servers' ? <McpServersTab /> : <McpGatewaysTab />}
      </div>
    </>
  );
}
