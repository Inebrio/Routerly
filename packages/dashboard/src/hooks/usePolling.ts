import { useEffect } from 'react';

/** Calls `load` now and then every `ms`: nothing while the tab is hidden, at once when it is back, never two at a time. */
export function usePolling(load: () => Promise<void>, ms = 20_000): void {
  useEffect(() => {
    let running = false;
    const run = () => {
      if (running) return;
      running = true;
      void load().finally(() => { running = false; });
    };
    // The first read happens even in a background tab: the page must not open empty.
    run();
    const id = setInterval(() => { if (!document.hidden) run(); }, ms);
    const onVisible = () => { if (!document.hidden) run(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { clearInterval(id); document.removeEventListener('visibilitychange', onVisible); };
  }, [load, ms]);
}
