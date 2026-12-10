import { homedir } from 'node:os';
import { join } from 'node:path';

const base = process.env['ROUTERLY_HOME'] ?? join(homedir(), '.routerly');

export const CONFIG_PATHS = {
  base,
  config: join(base, 'config'),
  data: join(base, 'data'),
  settings: join(base, 'config', 'settings.json'),
  models: join(base, 'config', 'models.json'),
  routers: join(base, 'config', 'routers.json'),
  users: join(base, 'config', 'users.json'),
  roles: join(base, 'config', 'roles.json'),
  modules: join(base, 'config', 'modules.json'),
  profiles: join(base, 'config', 'profiles.json'),
  connections: join(base, 'config', 'connections.json'),
  instances: join(base, 'config', 'instances.json'),
  experiments: join(base, 'config', 'experiments.json'),
  spendGroups: join(base, 'config', 'spend-groups.json'),
  spendLimits: join(base, 'config', 'spend-limits.json'),
  mcpServers: join(base, 'config', 'mcp-servers.json'),
  mcpGateways: join(base, 'config', 'mcp-gateways.json'),
  mcpOauth: join(base, 'config', 'mcp-oauth.json'),
  ssoProviders: join(base, 'config', 'sso-providers.json'),
  toolLoop: join(base, 'data', 'tool-loop.json'),
  conversationCache: join(base, 'data', 'conversation-cache.json'),
  reasoningReplay: join(base, 'data', 'reasoning-replay.json'),
  quotaAlertState: join(base, 'data', 'quota-alert-state.json'),
  usageAlertState: join(base, 'data', 'usage-alert-state.json'),
  providerLimits: join(base, 'data', 'provider-limits.json'),
  usage: join(base, 'data', 'usage.ndjson'),
  activity: join(base, 'data', 'activity.ndjson'),
  usageLegacyJson: join(base, 'data', 'usage.json'),
  notifications: join(base, 'data', 'notifications.json'),
  audit: join(base, 'data', 'audit.json'),
  updateAnnouncement: join(base, 'data', 'update-announcement.json'),
  secret: join(base, 'config', 'secret'),
} as const;

export type ConfigFile = keyof typeof CONFIG_PATHS;
