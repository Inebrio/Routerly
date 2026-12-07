import type { LegacyRouterSwitches, RouterConfig } from '@routerly/shared';

/**
 * The two inhibit switches of a router on the wire (ROUT-1149). `inhibit*` is what is stored; the
 * `allow*` names of ROUT-1065 stay as deprecated aliases with the opposite value, in requests and
 * responses, so existing clients keep working.
 */

export type RouterInhibitSwitches = Pick<RouterConfig, 'inhibitCacheRewrites' | 'inhibitCostlierModels'>;

const SWITCHES = [
  { field: 'inhibitCacheRewrites', legacy: 'allowCacheRewrites' },
  { field: 'inhibitCostlierModels', legacy: 'allowCostlierModels' },
] as const;

const invalid = (path: string, message: string, expected: string) => ({ error: 'validation_failed', message, fields: [{ path, message: expected }] });

/**
 * Reads the switches of a create or update body, under either name. A switch not given is left out.
 * `error` is the 400 body: a value that is not a boolean, or the two names of one switch disagreeing.
 */
export function parseRouterSwitches(body: object): { switches: RouterInhibitSwitches } | { error: ReturnType<typeof invalid> } {
  const raw = body as Record<string, unknown>;
  const switches: RouterInhibitSwitches = {};
  for (const { field, legacy } of SWITCHES) {
    for (const path of [field, legacy]) {
      if (raw[path] !== undefined && typeof raw[path] !== 'boolean') return { error: invalid(path, `Invalid ${path}`, 'expected a boolean') };
    }
    const current = raw[field] as boolean | undefined;
    const old = raw[legacy] as boolean | undefined;
    if (current !== undefined && old === current) {
      return { error: invalid(legacy, `${legacy} contradicts ${field}`, `must be the opposite of ${field}, or left out`) };
    }
    const value = current ?? (old === undefined ? undefined : !old);
    if (value !== undefined) switches[field] = value;
  }
  return { switches };
}

/** Both names of both switches, always explicit: absent in the stored router = nothing inhibited. */
export function routerSwitchView(router: RouterConfig): Required<RouterInhibitSwitches & LegacyRouterSwitches> {
  const inhibitCacheRewrites = router.inhibitCacheRewrites === true;
  const inhibitCostlierModels = router.inhibitCostlierModels === true;
  return { inhibitCacheRewrites, inhibitCostlierModels, allowCacheRewrites: !inhibitCacheRewrites, allowCostlierModels: !inhibitCostlierModels };
}
