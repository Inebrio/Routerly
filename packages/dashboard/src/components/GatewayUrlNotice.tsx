import { useTranslation, Trans } from 'react-i18next';
import { Link } from 'react-router-dom';
import { AlertTriangle } from 'lucide-react';
import type { CSSProperties } from 'react';
import { useAuth } from '../AuthContext';

/**
 * Shown next to any address meant for clients when that address only works on the machine running Routerly
 * (ROUT-1283): the one way the dashboard tells the operator to set the Public URL.
 */
export function GatewayUrlNotice({ loopback, style }: { loopback: boolean | undefined; style?: CSSProperties }) {
  return loopback ? <LoopbackNotice style={style} /> : null;
}

function LoopbackNotice({ style }: { style: CSSProperties | undefined }) {
  const { t } = useTranslation();
  const canSettings = useAuth().can('settings:read');
  return (
    <div className="notice-warning" role="note" data-testid="gateway-url-notice" style={style}>
      <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} aria-hidden />
      <span>
        {canSettings
          ? <Trans i18nKey="common.gatewayUrl.loopbackNotice" components={{ settingsLink: <Link to="/dashboard/settings/general" className="inline-link" /> }} />
          : t('common.gatewayUrl.loopbackNoticeNoAccess')}
      </span>
    </div>
  );
}
