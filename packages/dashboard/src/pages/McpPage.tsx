import { useTranslation } from 'react-i18next';
import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { useAuth } from '../AuthContext';
import { SectionTabs } from '../components/SectionTabs';
import { McpGatewaysTab } from './McpGatewaysTab';
import { McpServersTab } from './McpServersTab';

/** The whole MCP Gateway area is for whoever holds `mcpgw:read`; everyone else is sent home (no dead link in the menu either). */
export function McpGuard() {
  const { can } = useAuth();
  return can('mcpgw:read') ? <Outlet /> : <Navigate to="/dashboard/overview" replace />;
}

/**
 * MCP Gateway section (`/dashboard/mcp`): gateways (endpoints offered to clients) and the connected
 * servers (the MCP servers Routerly reaches; tab "Connections"). Two tabs (`SectionTabs`, one URL each); detail and creation have pages of their own.
 */
export function McpPage() {
  const { t } = useTranslation();
  const servers = useLocation().pathname.endsWith('/mcp/servers');
  return (
    <>
      <div className="page-header">
        <h1>{t('mcpGateway.title')}</h1>
        <p>{t('mcpGateway.subtitle')}</p>
        <SectionTabs label={t('mcpGateway.title')} tabs={[
          { to: '/dashboard/mcp', end: true, label: t('mcpGateway.tabs.gateways') },
          { to: '/dashboard/mcp/servers', end: true, label: t('mcpGateway.tabs.servers') },
        ]} />
      </div>
      <div className="page-body">
        {servers ? <McpServersTab /> : <McpGatewaysTab />}
      </div>
    </>
  );
}
