import { useState } from 'react';
import { useTranslation, Trans } from 'react-i18next';
import { CLIENT_REGISTRY, buildMcpSnippet, mcpAddressReach, type AddressReach, type ClientMeta, type McpTransport } from '@routerly/shared';
import { ClientLogo } from './ClientLogo';
import { CopyBlock } from './CopyBlock';
import { SearchableSelect } from './SearchableSelect';
import { SegmentedChoice } from './SegmentedChoice';
import { useGatewayInfo } from '../hooks/useGatewayUrl';
import { GatewayUrlNotice } from './GatewayUrlNotice';

const hintCodeComponents = { code: <code /> };

/** Where each client expects its MCP configuration, and anything it needs done
 *  besides pasting the snippet. Verified against each client's own docs. */
const CLIENT_HINT_KEYS: Record<string, string> = {
  'claude-code': 'common.mcpClientGuide.hints.claudeCode',
  'claude-desktop': 'common.mcpClientGuide.hints.claudeDesktop',
  'chatgpt-desktop': 'common.mcpClientGuide.hints.chatgptDesktop',
  codex: 'common.mcpClientGuide.hints.codex',
  opencode: 'common.mcpClientGuide.hints.opencode',
  openclaw: 'common.mcpClientGuide.hints.openclaw',
  cursor: 'common.mcpClientGuide.hints.cursor',
  cline: 'common.mcpClientGuide.hints.cline',
  zed: 'common.mcpClientGuide.hints.zed',
};

const TRANSPORTS: readonly McpTransport[] = ['http', 'stdio'];

const MCP_CLIENTS: readonly ClientMeta[] = CLIENT_REGISTRY.filter(c => c.modes.includes('mcp'));

/**
 * Per-client wiring for Routerly's MCP server: pick a client and how it connects
 * (over the network, or by spawning the local CLI), get the snippet with the token
 * already in it.
 *
 * `token` is the freshly minted value on the creation page and a placeholder in
 * the profile tab, which never holds a token after the one-time reveal.
 * `fixedClient` drops the picker (the client's own Connect page).
 */
export function McpClientGuide({ token, fixedClient }: { token: string; fixedClient?: string | undefined }) {
  const { t } = useTranslation();
  const [clientId, setClientId] = useState(fixedClient ?? MCP_CLIENTS[0]?.id ?? '');
  const [transport, setTransport] = useState<McpTransport>('http');
  const gateway = useGatewayInfo();
  const client = MCP_CLIENTS.find(c => c.id === (fixedClient ?? clientId));
  if (!client) return null;

  let reach: AddressReach | undefined;
  if (gateway && transport === 'http') {
    try { reach = gateway.loopback ? 'loopback' : mcpAddressReach(gateway.url); } catch { /* not an http(s) URL: nothing to say */ }
  }
  // The Connect page already warns about a loopback address for every snippet on it.
  if (fixedClient && reach === 'loopback') reach = undefined;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {!fixedClient && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <ClientLogo id={client.id} label={client.label} size={32} />
          <SearchableSelect
            options={MCP_CLIENTS.map(c => ({ value: c.id, label: c.label }))}
            value={clientId}
            onChange={setClientId}
            ariaLabel={t('common.mcpClientGuide.clientAriaLabel')}
            style={{ maxWidth: 260 }}
          />
        </div>
      )}

      {/* own block: a flex column would stretch the inline control to full width */}
      <div>
        <SegmentedChoice
          options={TRANSPORTS.map(key => ({ key, label: t(`common.mcpClientGuide.transport.${key}`) }))}
          value={transport}
          onChange={setTransport}
          label={t('common.mcpClientGuide.transportAriaLabel')}
        />
      </div>

      <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', margin: 0, lineHeight: 1.5, overflowWrap: 'anywhere' }}>
        <Trans
          i18nKey={transport === 'stdio' ? 'common.mcpClientGuide.hints.stdio' : CLIENT_HINT_KEYS[client.id] ?? ''}
          components={hintCodeComponents}
        />
      </p>

      <GatewayUrlNotice reach={reach} style={{ marginBottom: 0 }} />
      {gateway === null
        ? <div className="spinner" />
        : <CopyBlock text={buildMcpSnippet(client, gateway.url, token, transport)} />}
    </div>
  );
}
