import { useEffect, useState } from 'react';
import type { RouterCacheSettings } from '@routerly/shared';
import { getRouterCacheSettings, type Router } from '../api';

export type CacheSettingsRead =
  | { state: 'off' | 'loading' | 'error'; data?: undefined }
  | { state: 'loaded'; data: RouterCacheSettings };

/**
 * What the cache inhibition of a router holds back, as the service says it (ROUT-1071): the dashboard
 * computes nothing. Asked only for a plain router that inhibits cache rewrites, again after every change
 * of the router (a save), and never showing the answer of a previous one.
 */
export function useRouterCacheSettings(router: Router | null | undefined): CacheSettingsRead {
  const asked = router && (router.kind ?? 'router') === 'router' && router.inhibitCacheRewrites === true ? router : null;
  const [read, setRead] = useState<{ router: Router; result: CacheSettingsRead } | null>(null);
  useEffect(() => {
    if (!asked) return;
    let stale = false;
    getRouterCacheSettings(asked.id).then(
      data => { if (!stale) setRead({ router: asked, result: { state: 'loaded', data } }); },
      () => { if (!stale) setRead({ router: asked, result: { state: 'error' } }); },
    );
    return () => { stale = true; };
  }, [asked]);
  if (!asked) return { state: 'off' };
  return read?.router === asked ? read.result : { state: 'loading' };
}
