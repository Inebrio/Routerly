import type { SpendGroupConfig } from '@routerly/shared';

/** Pure tree helpers of spend groups (ROUT-625); the budget module owns the measuring. */

/** The group that directly contains `routerId`, if any. */
export function groupOfRouter(groups: SpendGroupConfig[], routerId: string): SpendGroupConfig | undefined {
  return groups.find(g => g.routerIds.includes(routerId));
}

/** `group` and its ancestors, nearest first. Stops on a missing parent or a cycle. */
export function groupChain(groups: SpendGroupConfig[], group: SpendGroupConfig): SpendGroupConfig[] {
  const chain: SpendGroupConfig[] = [];
  const seen = new Set<string>();
  for (let g: SpendGroupConfig | undefined = group; g && !seen.has(g.id); g = g.parentId ? groups.find(x => x.id === g!.parentId) : undefined) {
    seen.add(g.id);
    chain.push(g);
  }
  return chain;
}

/** Ids of `groupId` and of every group below it. */
export function subtreeGroupIds(groups: SpendGroupConfig[], groupId: string): Set<string> {
  const ids = new Set<string>([groupId]);
  for (let grew = true; grew;) {
    grew = false;
    for (const g of groups) if (g.parentId && ids.has(g.parentId) && !ids.has(g.id)) { ids.add(g.id); grew = true; }
  }
  return ids;
}

/** Routers of `groupId` and of every group below it: the routers whose spend the group sums. */
export function subtreeRouterIds(groups: SpendGroupConfig[], groupId: string): Set<string> {
  const ids = subtreeGroupIds(groups, groupId);
  return new Set(groups.filter(g => ids.has(g.id)).flatMap(g => g.routerIds));
}
