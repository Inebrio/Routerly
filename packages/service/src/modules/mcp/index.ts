import { defineModule, type RouterlyModule } from '../../core/index.js'
import { MCP_TOOLS } from '../../core/tokens.js'
import { updateConfig } from '../config/loader.js'
import { migrateMcpGateway } from './gateway/migrate.js'
import { createMcpToolRegistry, type McpToolEntry } from './registry.js'
import {
  listModelsTool,
  getModelInstanceTool,
  testModelTool,
  routePreviewTool,
  usageSummaryTool,
  getCallTool,
  budgetStatusTool,
  metricsSnapshotTool,
  modelHealthTool,
  listRoutersTool,
  getRouterTool,
  listExperimentsTool,
  getExperimentMetricsTool,
} from './tools/read.js'
import { createRouterTokenTool, cloneRouterTool, cloneExperimentTool, createExperimentTokenTool, setAuxiliaryRequestsTool, reorderRouterModelsTool, setConnectionQuotaCostTool, setConnectionQuotaAlertsTool, refreshConnectionQuotaTool, setQuotaProviderTool, resumeConnectionTool, setQuotaWeightsTool, setModelKindTool, setModelPriceScheduleTool, setModelThinkingTool, detectModelReasoningTool, setProfilePolicyTool, setRoutingModelsTool, setInertiaPolicyTool, setQuotaThrottlePolicyTool, setRouterCacheSettingsTool, setRouterQuotaConsumptionAlertTool, setUsageAlertsTool, setRouterQuotaLastResortTool, setRouterForwardUnreadableTool, setRouterFixedEffortTool, setRouterProfilesTool, setSummaryFallbackModelsTool, updateProfileTool, updateRouterConfigTool } from './tools/write.js'
import { listRequestsTool, listErrorsTool, listTimelineTool, getRequestTool } from './tools/requests.js'
import { getRouterConfigTool, listProfilesTool, getProfileTool, listConnectionsTool, getConnectionQuotaTool, getQuotaConsumptionTool, getRouterCacheSettingsTool, getRouterRoutingTool, listConfigChangesTool, revertConfigChangeTool, getSettingsTool, updateSettingsTool } from './tools/config.js'

import { applyConfigImportTool, exportConfigTool, previewConfigImportTool } from './tools/config-transfer.js'
import { deleteSpendLimitTool, listSpendGroupsTool, getSpendGroupDashboardTool, listSpendLimitsTool, setSpendLimitTool } from './tools/spend.js'

/** Built-in tools, each carrying the DI token its backing module registers. */
const BUILT_IN_TOOLS: McpToolEntry[] = [
  listModelsTool,
  getModelInstanceTool,
  testModelTool,
  routePreviewTool,
  usageSummaryTool,
  getCallTool,
  budgetStatusTool,
  metricsSnapshotTool,
  modelHealthTool,
  listRoutersTool,
  getRouterTool,
  getRouterConfigTool,
  listProfilesTool,
  getProfileTool,
  listConnectionsTool,
  getConnectionQuotaTool,
  getQuotaConsumptionTool,
  listRequestsTool,
  listErrorsTool,
  listTimelineTool,
  getRequestTool,
  createRouterTokenTool,
  cloneRouterTool,
  cloneExperimentTool,
  createExperimentTokenTool,
  reorderRouterModelsTool,
  setRouterQuotaLastResortTool,
  setRouterForwardUnreadableTool,
  setRouterFixedEffortTool,
  setConnectionQuotaCostTool,
  setConnectionQuotaAlertsTool,
  refreshConnectionQuotaTool,
  setQuotaProviderTool,
  resumeConnectionTool,
  setQuotaWeightsTool,
  setModelKindTool,
  setModelPriceScheduleTool,
  setModelThinkingTool,
  detectModelReasoningTool,
  setRouterQuotaConsumptionAlertTool,
  setUsageAlertsTool,
  getRouterCacheSettingsTool,
  setRouterCacheSettingsTool,
  setAuxiliaryRequestsTool,
  getRouterRoutingTool,
  setRoutingModelsTool,
  setSummaryFallbackModelsTool,
  setInertiaPolicyTool,
  setQuotaThrottlePolicyTool,
  updateRouterConfigTool,
  listConfigChangesTool,
  revertConfigChangeTool,
  getSettingsTool,
  updateSettingsTool,
  listExperimentsTool,
  getExperimentMetricsTool,
  setProfilePolicyTool,
  setRouterProfilesTool,
  updateProfileTool,
  exportConfigTool,
  previewConfigImportTool,
  applyConfigImportTool,
  listSpendGroupsTool,
  getSpendGroupDashboardTool,
  listSpendLimitsTool,
  setSpendLimitTool,
  deleteSpendLimitTool,
]

/**
 * MCP module (Plan 6). register() binds an empty MCP_TOOLS registry into the
 * container. start() contributes each built-in tool whose required DI token is
 * present, so a tool whose backing module is not bootstrapped stays ABSENT from
 * the registry (not a stub) and disappears when its module is disabled.
 */
export const mcpModule: RouterlyModule = defineModule({
  manifest: { id: 'mcp', version: '0.6.1', dependsOn: { config: '^0.6.1' } },
  /**
   * MCP used to be gated by two gateway-wide permissions. It is now personal (a
   * token grants exactly its owner's permissions), so those permissions no longer
   * exist in the union and would sit as dead strings inside stored custom roles.
   * Strip them once, on boot. Built-in roles are code, so they need no migration.
   */
  async migrate() {
    const dead = new Set(['mcp:read', 'mcp:manage'])
    await updateConfig('roles', (roles) => {
      let changed = false
      const cleaned = roles.map((role) => {
        const permissions = role.permissions.filter((p) => !dead.has(p))
        if (permissions.length === role.permissions.length) return role
        changed = true
        return { ...role, permissions }
      })
      return changed ? cleaned : roles
    })
    await migrateMcpGateway()
  },
  register({ container }) {
    container.register(MCP_TOOLS, createMcpToolRegistry())
  },
  async start({ container }) {
    const registry = container.resolve(MCP_TOOLS)
    for (const tool of BUILT_IN_TOOLS) {
      // ponytail: DI-token presence IS the enable proxy; replace with Plan 0
      // isModuleEnabled when available.
      if (container.has(tool.requires)) {
        registry.contribute({ id: tool.name, value: tool })
      }
    }
  },
})
