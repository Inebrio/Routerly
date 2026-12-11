import type { RoleConfig, Permission } from '@routerly/shared';

/**
 * Permissions union, kept in sync with the `Permission` type in
 * packages/shared/src/types/config.ts. Source of truth for the Admin role.
 */
export const ALL_PERMISSIONS: Permission[] = [
  'router:read', 'router:write',
  'model:read', 'model:write',
  'user:read', 'user:write',
  'report:read',
  'settings:read', 'settings:write',
  'notification:write',
  'token:read', 'token:write',
  'role:write',
  'audit:read',
  'modules:read',
  'connections:read', 'connections:manage',
  'resilience:read', 'resilience:manage',
  'profiles:read', 'profiles:manage',
  'optimizers:read', 'optimizers:manage',
  'experiments:read', 'experiments:manage',
  'spend-groups:read', 'spend-groups:manage',
  'mcpgw:read', 'mcpgw:manage', 'mcpgw:use',
  'trace:capture', 'trace:read',
  'config:export', 'config:secrets', 'config:import',
];

export const BUILT_IN_ROLES: RoleConfig[] = [
  { id: 'admin',    name: 'Admin',    permissions: ALL_PERMISSIONS },
  { id: 'viewer',   name: 'Viewer',   permissions: ['router:read', 'model:read', 'report:read', 'settings:read', 'token:read', 'audit:read', 'modules:read', 'connections:read', 'profiles:read', 'optimizers:read', 'experiments:read', 'spend-groups:read', 'mcpgw:read'] },
  { id: 'operator', name: 'Operator', permissions: ['router:read', 'router:write', 'model:read', 'model:write', 'report:read', 'user:read', 'settings:read', 'token:read', 'token:write', 'notification:write', 'modules:read', 'connections:read', 'connections:manage', 'profiles:read', 'profiles:manage', 'optimizers:read', 'optimizers:manage', 'experiments:read', 'experiments:manage', 'spend-groups:read', 'spend-groups:manage', 'mcpgw:read', 'mcpgw:manage', 'mcpgw:use', 'config:export', 'config:import'] },
];

/** Merge built-in roles with custom roles (custom cannot shadow built-in IDs). */
export function getEffectiveRoles(customRoles: RoleConfig[]): RoleConfig[] {
  const builtInIds = new Set(BUILT_IN_ROLES.map(r => r.id));
  return [...BUILT_IN_ROLES, ...customRoles.filter(r => !builtInIds.has(r.id))];
}

export function resolvePermissions(roleId: string, allRoles: RoleConfig[]): Permission[] {
  return allRoles.find(r => r.id === roleId)?.permissions ?? [];
}
