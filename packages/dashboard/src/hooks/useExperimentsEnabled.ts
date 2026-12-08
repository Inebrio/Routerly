import { useEffect, useState } from 'react';
import { useAuth } from '../AuthContext';
import { getExperiments, type ApiError } from '../api';

/**
 * Whether the nav should offer Experiments at all: the permission decides, and a
 * 403 on the list route means the module itself is off. Same shape as
 * useClientsEnabled, which solves the identical problem for the clients module.
 */
export function useExperimentsEnabled(): boolean | null {
  const { can } = useAuth();
  const allowed = can('experiments:read');
  const [enabled, setEnabled] = useState<boolean | null>(null);

  useEffect(() => {
    if (!allowed) { setEnabled(false); return; }
    let cancelled = false;
    getExperiments()
      .then(() => { if (!cancelled) setEnabled(true); })
      .catch((err: ApiError) => {
        // Only a confirmed 403 (module disabled, the permission already passed)
        // hides the link; any other error leaves it unresolved rather than
        // looking identical to "genuinely disabled".
        if (!cancelled && err.status === 403) setEnabled(false);
      });
    return () => { cancelled = true; };
  }, [allowed]);

  return enabled;
}
