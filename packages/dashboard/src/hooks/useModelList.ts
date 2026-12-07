import { useEffect, useState } from 'react';
import { getModels, type Model } from '../api';
import { useAuth } from '../AuthContext';

export type ModelsState = 'loading' | 'loaded' | 'error';
export interface ModelList {
  /** The whole list of GET /api/models. `undefined` while loading or after an error: an error is never an empty list. */
  models: Model[] | undefined;
  state: ModelsState;
}

/**
 * The one read of the model list for the model selectors. Without `model:read` it never reads (ROUT-899): the
 * request would only fail. `enabled: false` skips the read for a reason of the caller's own.
 */
export function useModelList(enabled = true): ModelList {
  const [list, setList] = useState<ModelList>({ models: undefined, state: 'loading' });
  const { can } = useAuth();
  const read = enabled && can('model:read');
  useEffect(() => {
    if (!read) return;
    let live = true;
    const load = () => getModels()
      .then(models => { if (live) setList({ models, state: 'loaded' }); })
      .catch(() => { if (live) setList({ models: undefined, state: 'error' }); });
    load();
    // Re-read when the tab comes back (ROUT-1035): a connection switched off in another tab must explain itself here too.
    const onVisible = () => { if (document.visibilityState === 'visible') load(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { live = false; document.removeEventListener('visibilitychange', onVisible); };
  }, [read]);
  return list;
}
