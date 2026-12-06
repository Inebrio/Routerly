import type { CallConfig } from '@routerly/shared';
import { readConfig, writeConfig } from './loader.js';
import { backupConfigFile } from './backup.js';

const TOKENS_ON = [{ type: 'tokens', enabled: true }] as const;

/**
 * ROUT-306: no call-config policy is on by default any more. Before, a call configuration that was ON
 * without `policies` ran the mechanical `tokens` policy; to keep what runs today, only such an ON
 * configuration (router or profile) receives `tokens` on. A disabled configuration is left alone
 * (it opens with no policy on). NOT idempotent by data, so the caller runs it through `runOnce`.
 * Returns the number of routers + profiles changed.
 */
export async function migrateCallConfigPolicies(): Promise<number> {
  let count = 0;
  const fix = <T extends { callConfig?: CallConfig }>(item: T): T => {
    const c = item.callConfig;
    if (!c || !c.enabled || c.policies !== undefined) return item;
    count++;
    return { ...item, callConfig: { ...c, policies: TOKENS_ON.map((p) => ({ ...p })) } };
  };
  const routers = (await readConfig('routers')).map(fix);
  const routersChanged = count;
  const profiles = (await readConfig('profiles')).map((p) => fix(p as { callConfig?: CallConfig })) as Awaited<ReturnType<typeof readConfig<'profiles'>>>;
  if (routersChanged > 0) {
    await backupConfigFile('routers', 'pre-call-config-policies');
    await writeConfig('routers', routers);
  }
  if (count > routersChanged) {
    await backupConfigFile('profiles', 'pre-call-config-policies');
    await writeConfig('profiles', profiles);
  }
  return count;
}
