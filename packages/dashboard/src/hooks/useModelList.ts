import { useEffect, useState } from 'react';
import { getModels, type Model } from '../api';

export type ModelsState = 'loading' | 'loaded' | 'error';
export interface ModelList {
  /** The whole list of GET /api/models. `undefined` while loading or after an error: an error is never an empty list. */
  models: Model[] | undefined;
  state: ModelsState;
}

/** The one read of the model list for the model selectors. `enabled: false` skips the read. */
export function useModelList(enabled = true): ModelList {
  const [list, setList] = useState<ModelList>({ models: undefined, state: 'loading' });
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    getModels()
      .then(models => { if (live) setList({ models, state: 'loaded' }); })
      .catch(() => { if (live) setList({ models: undefined, state: 'error' }); });
    return () => { live = false; };
  }, [enabled]);
  return list;
}
