import { useEffect, useState } from 'react';
import { getUsage } from '../api';

export interface AllTimeActivity {
  /** `loading` while the lookup runs, `failed` when it could not be read: the caller then says nothing about history. */
  status: 'idle' | 'loading' | 'ready' | 'failed';
  hasHistory: boolean;
  /** Timestamp of the most recent call ever recorded (the service lists most recent first). */
  lastAt: string | null;
}

/**
 * Empty period: was there ever a request? One cheap read of the whole history
 * (page size 1), made only while `active` (the chosen period is empty and is not
 * already "all time"), so the empty state can tell "never used" from "nothing in this period".
 */
export function useAllTimeActivity(active: boolean, routerId?: string): AllTimeActivity {
  const [state, setState] = useState<AllTimeActivity>({ status: 'idle', hasHistory: false, lastAt: null });
  useEffect(() => {
    if (!active) { setState({ status: 'idle', hasHistory: false, lastAt: null }); return; }
    let live = true;
    setState({ status: 'loading', hasHistory: false, lastAt: null });
    getUsage('all', routerId, undefined, undefined, 1, 1)
      .then(d => live && setState({
        status: 'ready',
        hasHistory: d.summary.totalCalls > 0,
        lastAt: d.records?.[0]?.timestamp ?? null,
      }))
      .catch(() => live && setState({ status: 'failed', hasHistory: false, lastAt: null }));
    return () => { live = false; };
  }, [active, routerId]);
  return state;
}
