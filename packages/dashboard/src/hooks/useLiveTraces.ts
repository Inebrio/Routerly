import { useEffect, useRef } from 'react';
import { streamTraces } from '../api';

/** Live updates arrive as a burst: one refresh per window, however many trace steps landed in it. */
const LIVE_COALESCE_MS = 800;
/** Safety net when the live channel is unavailable. */
const LIVE_POLL_MS = 5000;

/**
 * Follow the traffic as it happens (ROUT-846, shared with the call page by ROUT-855). Every trace step asks for
 * a refresh; a burst of steps is served by one, so a busy router costs one request per window, not one per
 * step. The poll covers a missing or dropped live channel. `traceId` limits the stream to one request.
 */
export function useLiveTraces(enabled: boolean, refresh: () => Promise<unknown>, traceId?: string): void {
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    let stopStream: (() => void) | undefined;
    const run = (): void => { timer = undefined; void refreshRef.current(); };
    const schedule = (): void => { if (!timer && !stopped) timer = setTimeout(run, LIVE_COALESCE_MS); };
    void streamTraces(traceId ? { traceId } : {}, schedule).then(stop => { if (stopped) stop(); else stopStream = stop; });
    const poll = setInterval(schedule, LIVE_POLL_MS);
    return () => { stopped = true; clearInterval(poll); if (timer) clearTimeout(timer); stopStream?.(); };
  }, [enabled, traceId]);
}
