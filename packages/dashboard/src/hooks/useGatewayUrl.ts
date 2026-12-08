import { useEffect, useState } from 'react';
import { isLoopbackUrl } from '@routerly/shared';
import { getClients } from '../api';
import type { ClientsResponse } from '../api';

export interface GatewayInfo {
  /** Root address clients are configured with, no trailing slash. */
  url: string;
  /** 'publicUrl' when set in Settings, 'request' when the server used the address this page reached it on. */
  source: 'publicUrl' | 'request';
  /** The address only works on the machine running Routerly (localhost, 127.x, ::1). */
  loopback: boolean;
}

/** The one rule for the gateway address (ROUT-1282), read from a `GET /api/clients` answer or the browser as fallback. */
export function gatewayInfoOf(res: ClientsResponse | null | undefined): GatewayInfo {
  const base = res?.clients[0]?.baseUrl;
  if (!base) {
    const url = window.location.origin;
    return { url, source: 'request', loopback: isLoopbackUrl(url) };
  }
  return {
    url: base.replace(/\/$/, ''),
    source: res.baseUrlSource ?? 'request',
    loopback: res.baseUrlLoopback ?? isLoopbackUrl(base),
  };
}

/**
 * The address clients must be configured with and where it comes from: the Public URL when set, else the address the
 * server was reached on, from `GET /api/clients` (no permission needed). The browser's origin is used only when that
 * route does not answer. Null while loading, so no wrong address is ever shown.
 */
export function useGatewayInfo(): GatewayInfo | null {
  const [info, setInfo] = useState<GatewayInfo | null>(null);
  useEffect(() => {
    let live = true;
    getClients()
      .then(res => { if (live) setInfo(gatewayInfoOf(res)); })
      .catch(() => { if (live) setInfo(gatewayInfoOf(null)); });
    return () => { live = false; };
  }, []);
  return info;
}

/** Just the address: see useGatewayInfo. */
export function useGatewayUrl(): string | null {
  return useGatewayInfo()?.url ?? null;
}
