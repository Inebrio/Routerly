import type { RoutingPolicy } from '@routerly/shared';
import { inertiaModeOf } from '@routerly/shared';
import { readConfig } from '../../config/loader.js';

const withoutMode = (policies: unknown) =>
  Array.isArray(policies) && policies.some((p: RoutingPolicy) => p?.type === 'inertia' && p.enabled === true && !inertiaModeOf(p.config));

/**
 * ROUT-1269 (decision of ROUT-1265): saved `inertia` policies enabled without a valid `mode` are not migrated, since writing
 * `savings` would turn on a demote the operator never chose. They keep scoring only; this lists them, read-only, for the
 * startup log. A profile shared by several routers is listed once.
 */
export async function reportInertiaWithoutMode(): Promise<{ routers: { id: string; name: string }[]; profiles: { id: string; label: string }[] }> {
  const profiles = (await readConfig('profiles')).filter(p => withoutMode((p as { policies?: unknown }).policies)).map(p => ({ id: p.id, label: p.label }));
  const routers = (await readConfig('routers')).filter(r => withoutMode(r.policies)).map(r => ({ id: r.id, name: r.name }));
  return { routers, profiles };
}

/** Startup: one line per router or profile; a read failure is logged and never stops startup. */
export async function logInertiaWithoutMode(): Promise<void> {
  try {
    const { routers, profiles } = await reportInertiaWithoutMode();
    for (const p of profiles) console.log(`[startup] inertia: enabled without mode on profile ${p.label} (${p.id}), scores only`);
    for (const r of routers) console.log(`[startup] inertia: enabled without mode on router ${r.name} (${r.id}), scores only`);
  } catch (err) {
    console.warn(`[startup] inertia: mode check skipped: ${(err as Error).message}`);
  }
}
