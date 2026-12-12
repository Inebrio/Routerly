import { readConfig, updateConfig } from '../config/loader.js';
import { backupConfigFile } from '../config/backup.js';

const VALID = new Set(['off', '5m', '1h']);
const bad = (p: { type?: string; config?: Record<string, unknown> | null }) =>
  p?.type === 'llm' && !!p.config && 'memoryCacheTtl' in p.config && !VALID.has(p.config['memoryCacheTtl'] as string);

type Holder = { policies?: { type?: string; config?: Record<string, unknown> | null }[] };
const strip = <T extends Holder>(x: T, count: { n: number }): T => {
  if (!x.policies?.some(bad)) return x;
  return {
    ...x,
    policies: x.policies.map((p) => {
      if (!bad(p)) return p;
      count.n++;
      const { memoryCacheTtl: _drop, ...config } = p.config!;
      return { ...p, config };
    }),
  };
};

/**
 * `memoryCacheTtl` is now validated ('off' | '5m' | '1h'). A value saved before that and outside the set
 * already meant "no marker"; it is removed (absent = off) so the next save of the router or profile is not
 * refused. Valid values are untouched, nothing is switched on. Idempotent: no change, no backup.
 * Returns the number of llm policies cleaned.
 */
export async function migrateMemoryCacheTtl(): Promise<number> {
  const [routers, profiles] = await Promise.all([readConfig('routers'), readConfig('profiles')]);
  const has = (l: Holder[]) => l.some((x) => x.policies?.some(bad));
  const doRouters = has(routers as Holder[]);
  const doProfiles = has(profiles as unknown as Holder[]);
  if (!doRouters && !doProfiles) return 0;
  const count = { n: 0 };
  if (doRouters) {
    await backupConfigFile('routers', 'pre-memory-cache-ttl');
    await updateConfig('routers', (l) => l.map((x) => strip(x as Holder, count) as typeof x));
  }
  if (doProfiles) {
    await backupConfigFile('profiles', 'pre-memory-cache-ttl');
    await updateConfig('profiles', (l) => l.map((x) => strip(x as unknown as Holder, count) as unknown as typeof x));
  }
  return count.n;
}
