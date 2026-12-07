/**
 * Synchronous work that must run when the process is told to stop (SIGTERM, SIGINT) or exits.
 * The handler does not take over the decision to stop: it runs the work and steps aside.
 */
const cleanups = new Set<() => void>();

function runCleanups(): void {
  for (const cleanup of cleanups) {
    try { cleanup(); } catch (err) { console.error('[process-stop] cleanup failed:', err); }
  }
}

/**
 * Runs first and steps aside: `signal-exit` (brought by proper-lockfile) re-raises a signal only
 * when it is the only handler, so a handler that stays registered would keep the service alive.
 */
function onSignal(signal: NodeJS.Signals): void {
  runCleanups();
  process.removeListener(signal, onSignal);
  // Nobody else handles this signal: give back the default behaviour (the process ends).
  if (process.listenerCount(signal) === 0) return void process.kill(process.pid, signal);
  // Someone else decides what happens next; stay armed in case the process lives on.
  setImmediate(() => process.prependListener(signal, onSignal));
}

let installed = false;

/**
 * Registers `cleanup` (idempotent per function). It may run more than once (a signal followed by
 * the exit). Returns the function that removes it.
 */
export function onProcessStop(cleanup: () => void): () => void {
  if (!installed) {
    installed = true;
    process.prependListener('SIGTERM', onSignal);
    process.prependListener('SIGINT', onSignal);
    process.on('exit', runCleanups);
  }
  cleanups.add(cleanup);
  return () => { cleanups.delete(cleanup); };
}
