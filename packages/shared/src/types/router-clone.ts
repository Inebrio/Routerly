import type { Permission, RouterConfig, RouterKind } from './config.js';

/**
 * Name of a router copy: `{{label}}` replaced by the source name, then ` 2`, ` 3`, ... until it is
 * free. Names are compared without case and surrounding space, as router names are everywhere.
 * `takenNames` must be the names of the same scope (see {@link sameNameScope}).
 */
export function cloneName(sourceName: string, takenNames: readonly string[], pattern = '{{label}} copy'): string {
  const taken = new Set(takenNames.map(n => n.trim().toLowerCase()));
  const base = pattern.replace('{{label}}', () => sourceName);
  let candidate = base;
  for (let n = 2; taken.has(candidate.trim().toLowerCase()); n++) candidate = `${base} ${n}`;
  return candidate;
}

/** Passthrough names are unique among passthroughs; router and orchestrator names among themselves. */
export function sameNameScope(kind: RouterKind | undefined, otherKind: RouterKind | undefined): boolean {
  return (kind === 'passthrough') === (otherKind === 'passthrough');
}

/**
 * Permissions needed to copy a router: `router:write` always, plus the ones that guard what the source
 * carries (optimizers, compactor, rewrite, cache-rewrite inhibition: `optimizers:manage`; trace content:
 * `trace:capture`), so a copy never gives a role something it could not set itself.
 */
export function routerClonePermissions(router: RouterConfig): Permission[] {
  const perms: Permission[] = ['router:write'];
  const optimizers = (router.optimizers?.steps?.length ?? 0) > 0 || router.optimizersEnabled === true
    || router.compactor?.enabled === true || router.rewrite?.enabled === true || router.inhibitCacheRewrites === true;
  if (optimizers) perms.push('optimizers:manage');
  if (router.traceContent === true) perms.push('trace:capture');
  return perms;
}
