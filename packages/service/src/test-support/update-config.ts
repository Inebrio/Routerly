/**
 * Test double for `updateConfig` on top of the `readConfig` / `writeConfig` spies of a test:
 * it runs the mutator on the read copy and writes only when the mutator returned a new value,
 * and callers of one key wait their turn, which is the contract of the real function
 * (see modules/config/loader.ts).
 */
export function updateConfigVia(
  read: (key: string) => Promise<unknown>,
  write: (key: string, value: unknown) => Promise<unknown>,
): (key: string, mutate: (current: unknown) => unknown) => Promise<unknown> {
  const queues = new Map<string, Promise<unknown>>();
  return (key, mutate) => {
    const run = (queues.get(key) ?? Promise.resolve()).then(async () => {
      const current = await read(key);
      const next = await mutate(current);
      if (next !== current) await write(key, next);
      return next;
    });
    queues.set(key, run.catch(() => {}));
    return run;
  };
}
