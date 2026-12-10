import { SPEND_LIMIT_METRICS } from '@routerly/shared'
import { CONFIG_STORE } from '../../../core/tokens.js'
import type { McpToolEntry } from '../registry.js'
import { apiResult, errorResult, jsonResult } from './context.js'

/**
 * Spend limits over MCP (ROUT-1367): thin clients of the spend groups and spend limits routes, so
 * permissions, validation, errors and audit are the routes' own.
 */

const invalidId = (id: unknown) => typeof id !== 'string' || id === '' || id === '.' || id === '..'

export const listSpendGroupsTool: McpToolEntry = {
  name: 'list_spend_groups',
  description:
    "List the spend groups (organisation and team ceilings shared by several routers): parent, routers, limits and, in `usage`, how much of each limit is used and left. Same answer as GET /api/spend-groups. Requires the 'spend-groups:read' permission.",
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  scope: 'read',
  permission: 'spend-groups:read',
  requires: CONFIG_STORE,
  async handler(_input, _authCtx, api) {
    return apiResult(await api.request('GET', '/api/spend-groups'))
  },
}

export const getSpendGroupDashboardTool: McpToolEntry = {
  name: 'get_spend_group_dashboard',
  description:
    "Trend of one spend group: consumption over the window of one of its limits, the pace of every limit with its linear estimate (an `unknown` pace says why in `reason`) and the breakdown by router, model, token (also needs 'report:read') and sub-group. Same answer as GET /api/spend-groups/:id/dashboard. Requires the 'spend-groups:read' permission.",
  inputSchema: {
    type: 'object',
    properties: {
      groupId: { type: 'string', description: 'Group id (list_spend_groups gives them).' },
      limit: { type: 'integer', minimum: 0, description: 'Index of the group limit whose window is read, 0 (default) is the first.' },
    },
    required: ['groupId'],
    additionalProperties: false,
  },
  scope: 'read',
  permission: 'spend-groups:read',
  requires: CONFIG_STORE,
  async handler(input, _authCtx, api) {
    const { groupId, limit } = (input ?? {}) as { groupId?: unknown; limit?: unknown }
    if (invalidId(groupId)) return errorResult('groupId is required')
    return apiResult(await api.request('GET', `/api/spend-groups/${encodeURIComponent(groupId as string)}/dashboard`, { query: { limit: limit === undefined ? undefined : String(limit) } }))
  },
}

export const listSpendLimitsTool: McpToolEntry = {
  name: 'list_spend_limits',
  description:
    "List the spend limits on users and models with their consumption (`usage`: current and remaining per limit). `includeInherited` adds the spend group ceilings (origin 'group') and the all-routers limits of models (origin 'model', only with 'model:read'). An entry with `orphan: true` points at a user, model or group that no longer exists: it measures nothing and can be deleted. Same answer as GET /api/spend-limits. Requires the 'spend-groups:read' permission.",
  inputSchema: {
    type: 'object',
    properties: {
      userId: { type: 'string' },
      modelId: { type: 'string' },
      spendGroupId: { type: 'string' },
      includeInherited: { type: 'boolean' },
    },
    additionalProperties: false,
  },
  scope: 'read',
  permission: 'spend-groups:read',
  requires: CONFIG_STORE,
  async handler(input, _authCtx, api) {
    const { userId, modelId, spendGroupId, includeInherited } = (input ?? {}) as { userId?: string; modelId?: string; spendGroupId?: string; includeInherited?: boolean }
    return apiResult(await api.request('GET', '/api/spend-limits', { query: { userId, modelId, spendGroupId, view: includeInherited === true ? 'all' : undefined } }))
  },
}

const target = (what: string) => ({ type: ['string', 'null'], description: `${what} Null removes it (with id only).` })

export const setSpendLimitTool: McpToolEntry = {
  name: 'set_spend_limit',
  description:
    "Create a spend limit, or change one when `id` is given (only the fields given change; `limits` replaces the whole list). A limit names a user, or a model for a user, or either inside a spend group. A second limit on the same user, model and group answers 409 spend_limit_duplicate: pass the `id` from list_spend_limits instead. Same validation and errors as POST /api/spend-limits and PATCH /api/spend-limits/:id. Requires the 'spend-groups:manage' permission.",
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'The limit to change. Omit it to create one.' },
      userId: target('User the limit applies to.'),
      modelId: target('Model the limit applies to.'),
      spendGroupId: target('Spend group the limit is inside.'),
      limits: {
        type: 'array',
        minItems: 1,
        description: "Required to create. With windowType 'period' give period; with 'rolling' give rollingAmount and rollingUnit.",
        items: {
          type: 'object',
          properties: {
            metric: { type: 'string', enum: [...SPEND_LIMIT_METRICS] },
            windowType: { type: 'string', enum: ['period', 'rolling'] },
            period: { type: 'string', enum: ['hourly', 'daily', 'weekly', 'monthly', 'yearly'] },
            rollingAmount: { type: 'integer', minimum: 1 },
            rollingUnit: { type: 'string', enum: ['second', 'minute', 'hour', 'day', 'week', 'month'] },
            value: { type: 'number', exclusiveMinimum: 0 },
          },
          required: ['metric', 'windowType', 'value'],
          additionalProperties: false,
        },
      },
    },
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'spend-groups:manage',
  requires: CONFIG_STORE,
  async handler(input, _authCtx, api) {
    const { id, ...body } = (input ?? {}) as Record<string, unknown>
    if (id === undefined) return apiResult(await api.request('POST', '/api/spend-limits', { body }))
    if (invalidId(id)) return errorResult('id must be the id of a spend limit')
    return apiResult(await api.request('PATCH', `/api/spend-limits/${encodeURIComponent(id as string)}`, { body }))
  },
}

export const deleteSpendLimitTool: McpToolEntry = {
  name: 'delete_spend_limit',
  description: "Delete a spend limit by `id` (list_spend_limits gives them), orphans included. Requires the 'spend-groups:manage' permission.",
  inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
  scope: 'write',
  permission: 'spend-groups:manage',
  requires: CONFIG_STORE,
  async handler(input, _authCtx, api) {
    const { id } = (input ?? {}) as { id?: unknown }
    if (invalidId(id)) return errorResult('id is required')
    const res = await api.request('DELETE', `/api/spend-limits/${encodeURIComponent(id as string)}`)
    return res.status < 400 ? jsonResult({ id, deleted: true }) : apiResult(res)
  },
}
