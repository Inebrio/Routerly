import { useEffect, useState } from 'react';
import { getClients } from '../api';

/**
 * The address clients must be configured with: the instance's Public URL (the
 * server falls back to the request's own origin), read from `GET /api/clients`,
 * which needs no permission. The browser's origin is used only when that route
 * does not answer. Null while loading, so no wrong address is ever shown.
 */
export function useGatewayUrl(): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void (async () => {
      let base: string | undefined;
      try {
        base = (await getClients()).clients[0]?.baseUrl;
      } catch { /* route unavailable: fall back below */ }
      if (live) setUrl((base || window.location.origin).replace(/\/$/, ''));
    })();
    return () => { live = false; };
  }, []);
  return url;
}
