import type { TFunction } from 'i18next';
import type { Permission } from '../api';

/** Human label of every permission: the single source for the Roles page and the token scope picker. */
export function permissionLabels(t: TFunction): Record<Permission, string> {
  return {
    'router:read':       t('roles.permissions.routerRead'),
    'router:write':      t('roles.permissions.routerWrite'),
    'model:read':         t('roles.permissions.modelRead'),
    'model:write':        t('roles.permissions.modelWrite'),
    'user:read':          t('roles.permissions.userRead'),
    'user:write':         t('roles.permissions.userWrite'),
    'report:read':        t('roles.permissions.reportRead'),
    'settings:read':      t('roles.permissions.settingsRead'),
    'settings:write':     t('roles.permissions.settingsWrite'),
    'notification:write': t('roles.permissions.notificationWrite'),
    'token:read':         t('roles.permissions.tokenRead'),
    'token:write':        t('roles.permissions.tokenWrite'),
    'role:write':         t('roles.permissions.roleWrite'),
    'audit:read':         t('roles.permissions.auditRead'),
    'modules:read':       t('roles.permissions.modulesRead'),
    'connections:read':   t('roles.permissions.connectionsRead'),
    'connections:manage': t('roles.permissions.connectionsManage'),
    'resilience:read':    t('roles.permissions.resilienceRead'),
    'resilience:manage':  t('roles.permissions.resilienceManage'),
    'profiles:read':      t('roles.permissions.profilesRead'),
    'profiles:manage':    t('roles.permissions.profilesManage'),
    'optimizers:read':    t('roles.permissions.optimizersRead'),
    'optimizers:manage':  t('roles.permissions.optimizersManage'),
    'experiments:read':   t('roles.permissions.experimentsRead'),
    'experiments:manage': t('roles.permissions.experimentsManage'),
    'spend-groups:read':   t('roles.permissions.spendGroupsRead'),
    'spend-groups:manage': t('roles.permissions.spendGroupsManage'),
    'mcpgw:read':         t('roles.permissions.mcpgwRead'),
    'mcpgw:manage':       t('roles.permissions.mcpgwManage'),
    'mcpgw:use':          t('roles.permissions.mcpgwUse'),
    'trace:capture':      t('roles.permissions.traceCapture'),
    'trace:read':         t('roles.permissions.traceRead'),
    'config:export':      t('roles.permissions.configExport'),
    'config:secrets':     t('roles.permissions.configSecrets'),
    'config:import':      t('roles.permissions.configImport'),
  };
}
