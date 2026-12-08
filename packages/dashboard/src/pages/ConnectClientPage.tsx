import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, ExternalLink, Terminal } from 'lucide-react';
import { buildSnippet, buildMcpSnippet } from '@routerly/shared';
import { getClients } from '../api';
import { useAuth } from '../AuthContext';
import type { ApiError, ClientListItem } from '../api';
import { ClientLogo } from '../components/ClientLogo';
import { CopyBlock } from '../components/CopyBlock';
import { GatewayUrlNotice } from '../components/GatewayUrlNotice';
import { gatewayInfoOf } from '../hooks/useGatewayUrl';
import type { GatewayInfo } from '../hooks/useGatewayUrl';
import {
  AUTO_MODEL, DOCS_BASE, MODE_HINT, PLACEHOLDER_MCP_TOKEN, PLACEHOLDER_TOKEN,
  SUPPORT_BADGE, SUPPORT_LABEL, isAutoConfigurable,
} from './connectShared';

const SECTION_TITLE: React.CSSProperties = {
  fontSize: '0.8rem', textTransform: 'uppercase', letterSpacing: '0.05em',
  color: 'var(--text-muted)', marginBottom: 6,
};

const SECTION_TEXT: React.CSSProperties = {
  fontSize: '0.85rem', color: 'var(--text-secondary)', margin: '0 0 10px', lineHeight: 1.55,
};

export function ConnectClientPage() {
  const { t } = useTranslation();
  const { id = '' } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const canReport = useAuth().can('report:read');
  const [client, setClient] = useState<ClientListItem | null>(null);
  const [gateway, setGateway] = useState<GatewayInfo | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    setLoading(true);
    getClients()
      .then(res => { setClient(res.clients.find(c => c.id === id) ?? null); setGateway(gatewayInfoOf(res)); })
      .catch((err: ApiError) => setError(err.message))
      .finally(() => setLoading(false));
  }, [id]);

  const back = (
    <button
      className="btn-icon"
      onClick={() => navigate('/dashboard/connect')}
      style={{ marginBottom: 16, display: 'inline-flex', padding: 4, width: 'fit-content' }}
    >
      <ArrowLeft size={16} />
      <span style={{ marginLeft: 6, fontSize: '0.8rem', fontWeight: 500 }}>{t('connectClient.backToConnect')}</span>
    </button>
  );

  if (loading) return <div className="loading-center"><div className="spinner" /></div>;

  if (error || !client) {
    return (
      <>
        <div className="page-header">{back}<h1>{t('connectClient.title')}</h1></div>
        <div className="page-body">
          {error ? (
            <div className="form-error">{t('connectClient.errors.loadFailed', { error })}</div>
          ) : (
            <div className="empty-state">
              <Terminal size={40} />
              <p>
                {t('connectClient.noClientPrefix')} <code>{id}</code>.
              </p>
            </div>
          )}
        </div>
      </>
    );
  }

  const snippet = buildSnippet(client, client.baseUrl, PLACEHOLDER_TOKEN);
  const mcpSnippet = client.modes.includes('mcp')
    ? buildMcpSnippet(client, client.baseUrl, PLACEHOLDER_MCP_TOKEN)
    : '';
  const cliCommand = `routerly clients configure ${client.id}`;
  const autoConfigurable = isAutoConfigurable(client.supportState);
  // Only the app's Codex mode reads the config file; its chat never reaches the gateway.
  const codexModeOnly = client.id === 'chatgpt-desktop';

  return (
    <>
      <div className="page-header">
        {back}
        <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
          <ClientLogo id={client.id} label={client.label} size={44} />
          <div>
            <h1 style={{ marginBottom: 6 }}>{client.label}</h1>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span className={`badge ${SUPPORT_BADGE[client.supportState]}`}>{SUPPORT_LABEL[client.supportState]}</span>
              <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{client.wireFormat} wire format</span>
              {client.modes.map(mode => (
                <span key={mode} className="badge badge-neutral" title={MODE_HINT[mode]}>
                  {mode.toUpperCase()}
                </span>
              ))}
              <a
                href={`${DOCS_BASE}${client.docSlug}`}
                target="_blank"
                rel="noopener noreferrer"
                style={{ fontSize: '0.78rem', color: 'var(--accent)', display: 'inline-flex', alignItems: 'center', gap: 4 }}
              >
                {t('connectClient.docs')} <ExternalLink size={12} />
              </a>
            </div>
          </div>
        </div>
      </div>

      <div className="page-body" style={{ display: 'flex', flexDirection: 'column', gap: 28, maxWidth: 900 }}>
        <GatewayUrlNotice loopback={gateway?.loopback} style={{ marginBottom: 0 }} />
        {codexModeOnly && (
          <div className="notice-info" role="note" style={{ marginBottom: 0 }}>{t('connectClient.chatgptDesktop.scope')}</div>
        )}

        {autoConfigurable && (
          <section>
            <div style={SECTION_TITLE}>{t('connectClient.oneCommand.title')}</div>
            <p style={SECTION_TEXT}>
              {t('connectClient.oneCommand.description', { client: client.label, configPath: client.configPathHint })}
            </p>
            <CopyBlock text={cliCommand} />
          </section>
        )}

        {snippet !== '' && (
          <section>
            <div style={SECTION_TITLE}>
              {autoConfigurable ? t('connectClient.byHand.titleAlt') : client.configKind === 'ui' ? t('connectClient.byHand.titleUi') : t('connectClient.byHand.titleConfigFile')}
            </div>
            <p style={SECTION_TEXT}>
              {client.configKind === 'ui'
                ? t('connectClient.byHand.setValuesIn', { configPath: client.configPathHint })
                : <>{t('connectClient.byHand.putThisIn')} <code>{client.configPathHint}</code>.</>}
              {' '}{t('connectClient.byHand.replaceToken')}{' '}
              <code>{PLACEHOLDER_TOKEN}</code> {t('connectClient.byHand.withRouterToken')}{' '}
              <Link to="/dashboard/routers">{t('connectClient.byHand.createOne')}</Link> {t('connectClient.byHand.onRoutersPage')}
            </p>
            <CopyBlock text={snippet} />
            {client.modes.includes('llm') && (
              <p style={{ ...SECTION_TEXT, margin: '10px 0 0' }}>
                {t('connectClient.byHand.modelLabel')} <code>{AUTO_MODEL}</code> {t('connectClient.byHand.modelHint')}{' '}
                <Link to="/dashboard/models">{t('connectClient.byHand.modelsLink')}</Link> {t('connectClient.byHand.worksToo')}
                {client.wireFormat === 'openai' && ` ${t('connectClient.byHand.openaiCompatHint')}`}
              </p>
            )}
          </section>
        )}

        {mcpSnippet !== '' && (
          <section>
            <div style={SECTION_TITLE}>{t('connectClient.mcp.title')}</div>
            <p style={SECTION_TEXT}>
              {t('connectClient.mcp.description', { client: client.label })}{' '}
              <code>routerly token create {client.id} --for mcp</code> {t('connectClient.mcp.orFromYour')}{' '}
              <Link to="/dashboard/profile/tokens">{t('connectClient.mcp.profileLink')}</Link>.
            </p>
            <CopyBlock text={mcpSnippet} />
          </section>
        )}

        <section>
          <div style={SECTION_TITLE}>{t('connectClient.checkItWorked.title')}</div>
          <p style={SECTION_TEXT}>
            {client.id === 'microsoft-copilot'
              // The variables are read by the agent, not by the Copilot app.
              ? t('connectClient.checkItWorked.restartAgent')
              : t(codexModeOnly ? 'connectClient.chatgptDesktop.restart' : 'connectClient.checkItWorked.restart', { client: client.label })}{' '}
            {canReport ? <Link to="/dashboard/usage">{t('connectClient.checkItWorked.usageLink')}</Link> : t('connectClient.checkItWorked.usageLink')}. {t('connectClient.checkItWorked.cliReports')}
          </p>
          <CopyBlock text="routerly clients doctor" />
        </section>
      </div>
    </>
  );
}
