import { useTranslation, Trans } from 'react-i18next';
import { Link } from 'react-router-dom';
import { AlertTriangle } from 'lucide-react';
import type { CSSProperties } from 'react';
import type { AddressReach } from '@routerly/shared';
import { useAuth } from '../AuthContext';

const KEYS: Record<Exclude<AddressReach, 'public'>, string> = {
  loopback: 'common.gatewayUrl.loopbackNotice',
  private: 'common.gatewayUrl.privateNotice',
  insecure: 'common.gatewayUrl.insecureNotice',
};

/**
 * Shown next to any address meant for clients when that address only works on the machine running Routerly
 * (ROUT-1283): the one way the dashboard tells the operator to set the Public URL. `reach` (ROUT-1286, MCP snippets)
 * also warns about a local-network address and about plain http on a public one.
 */
export function GatewayUrlNotice({ loopback, reach, style }: { loopback?: boolean | undefined; reach?: AddressReach | undefined; style?: CSSProperties }) {
  const kind = reach ?? (loopback ? 'loopback' : undefined);
  return kind && kind !== 'public' ? <AddressNotice kind={kind} style={style} /> : null;
}

function AddressNotice({ kind, style }: { kind: keyof typeof KEYS; style: CSSProperties | undefined }) {
  const { t } = useTranslation();
  // Only who can change the Public URL gets the link; everyone else is told to ask.
  const canSettings = useAuth().can('settings:write');
  return (
    <div className="notice-warning" role="note" data-testid="gateway-url-notice" style={style}>
      <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} aria-hidden />
      <span>
        {canSettings
          ? <Trans i18nKey={KEYS[kind]} components={{ settingsLink: <Link to="/dashboard/settings/general" className="inline-link" /> }} />
          : t(`${KEYS[kind]}NoAccess`)}
      </span>
    </div>
  );
}
