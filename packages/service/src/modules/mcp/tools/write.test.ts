import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { McpAuthContext, RouterConfig } from '@routerly/shared'

vi.mock('../../config/loader.js', () => ({
  readConfig: vi.fn(),
  writeConfig: vi.fn(),
  updateConfig: vi.fn(),
  ConfigUpdateAbort: class extends Error { constructor(public status: number, public body: unknown) { super('aborted') } },
}))

import { readConfig, writeConfig, updateConfig } from '../../config/loader.js'
import { createRouterTokenTool, cloneRouterTool, cloneExperimentTool, createExperimentTokenTool, setRouterQuotaLastResortTool, setRouterForwardUnreadableTool } from './write.js'
import { setSpendLimitTool, deleteSpendLimitTool } from './spend.js'
import { toolAccess } from '../access.js'
import { TEST_MCP_TOKEN } from '../../../test-support/mcp-auth.js'
import { expectNoSecrets } from './expectNoSecrets.js'
import { mcpAuthContext, noApi } from '../../../test-support/mcp-auth.js'

const mockReadConfig = vi.mocked(readConfig)
const mockWriteConfig = vi.mocked(writeConfig)

const SECRET_KEY = 'sk-secret-openai-key-abc123'

function makeRouter(overrides: Partial<RouterConfig> = {}): RouterConfig {
  return {
    id: 'proj-1',
    name: 'Alpha',
    models: [{ modelId: 'openai/gpt-4o' }],
    ...overrides,
  } as RouterConfig
}

/** Auth context reaching exactly the given router, so routerId stays optional. */
function authCtx(router = makeRouter()): McpAuthContext {
  return mcpAuthContext({ routers: [router] })
}

beforeEach(() => {
  mockReadConfig.mockReset()
  mockWriteConfig.mockReset()
  mockWriteConfig.mockResolvedValue(undefined as never)
  // Same contract as the real updateConfig: mutate the fresh read, write only on change.
  vi.mocked(updateConfig).mockImplementation((async (key: never, mutate: (c: unknown) => unknown) => {
    const cur = await mockReadConfig(key)
    const next = await mutate(cur)
    if (next !== cur) await mockWriteConfig(key, next as never)
    return next
  }) as never)
})

const MANUAL = 'sk-rt-manual-value-0123456789abcdef'

/** A management API answering one POST like the token routes do, recording the call. */
function tokenApi(status = 200, body: unknown = { token: MANUAL, tokenInfo: { id: 't-1', tokenSnippet: MANUAL.slice(0, 10), createdAt: '2026-12-09T00:00:00.000Z', scopes: ['chat'] } }) {
  const calls: Array<{ method: string; path: string; body: unknown }> = []
  return { calls, api: { request: async (method: string, path: string, opts?: { body?: unknown }) => { calls.push({ method, path, body: opts?.body }); return { status, body } } } as never }
}

describe('createRouterTokenTool', () => {
  it('is a write-scoped tool gated on token:write with an optional token value', () => {
    expect(createRouterTokenTool.name).toBe('create_router_token')
    expect(createRouterTokenTool.scope).toBe('write')
    expect(createRouterTokenTool.permission).toBe('token:write')
    expect(createRouterTokenTool.requires.key).toBe('config.store')
    expect((createRouterTokenTool.inputSchema as any).properties.token.type).toBe('string')
  })

  it('creates through POST /api/routers/:id/tokens with the manual value and returns no raw token', async () => {
    const { api, calls } = tokenApi()
    const res = await createRouterTokenTool.handler({ token: MANUAL, scopes: ['chat'] }, authCtx(), api)
    expect(calls).toEqual([{ method: 'POST', path: '/api/routers/proj-1/tokens', body: { token: MANUAL, scopes: ['chat'], labels: undefined } }])
    expect(res.isError).toBeUndefined()
    expect(JSON.parse(res.content[0]!.text)).toEqual({ id: 't-1', tokenSnippet: MANUAL.slice(0, 10), createdAt: '2026-12-09T00:00:00.000Z', scopes: ['chat'] })
    expect(res.content[0]!.text).not.toContain(MANUAL)
    expect(mockWriteConfig).not.toHaveBeenCalled()
  })

  it('carries the route error code: 400 rule and 409 token_taken', async () => {
    const bad = await createRouterTokenTool.handler({ token: 'x' }, authCtx(), tokenApi(400, { error: 'token_prefix', message: 'must start with sk-rt-' }).api)
    expect(bad.isError).toBe(true)
    expect(bad.content[0]!.text).toBe('400 token_prefix: must start with sk-rt-')
    const taken = await createRouterTokenTool.handler({ token: MANUAL }, authCtx(), tokenApi(409, { error: 'token_taken', message: 'already in use' }).api)
    expect(taken.content[0]!.text).toBe('409 token_taken: already in use')
    expect(taken.content[0]!.text).not.toContain(MANUAL)
  })

  it('refuses a router out of reach without calling the API', async () => {
    const { api, calls } = tokenApi()
    const res = await createRouterTokenTool.handler({ routerId: 'other' }, authCtx(), api)
    expect(res.isError).toBe(true)
    expect(calls).toHaveLength(0)
  })
})

describe('createExperimentTokenTool (ROUT-1314)', () => {
  it('is a write-scoped tool gated on experiments:manage', () => {
    expect(createExperimentTokenTool.name).toBe('create_experiment_token')
    expect(createExperimentTokenTool.scope).toBe('write')
    expect(createExperimentTokenTool.permission).toBe('experiments:manage')
  })

  it('creates through POST /api/experiments/:id/tokens and returns no raw token', async () => {
    const { api, calls } = tokenApi()
    const res = await createExperimentTokenTool.handler({ experimentId: 'exp-1' }, authCtx(), api)
    expect(calls).toEqual([{ method: 'POST', path: '/api/experiments/exp-1/tokens', body: { token: undefined } }])
    expect(Object.keys(JSON.parse(res.content[0]!.text)).sort()).toEqual(['createdAt', 'id', 'scopes', 'tokenSnippet'])
    expect(res.content[0]!.text).not.toContain(MANUAL)
  })

  it('requires experimentId and carries 409 token_taken', async () => {
    expect((await createExperimentTokenTool.handler({}, authCtx(), noApi)).isError).toBe(true)
    const taken = await createExperimentTokenTool.handler({ experimentId: 'exp-1', token: MANUAL }, authCtx(), tokenApi(409, { error: 'token_taken', message: 'already in use' }).api)
    expect(taken.content[0]!.text).toBe('409 token_taken: already in use')
  })
})

describe('setRouterQuotaLastResortTool (ROUT-1059)', () => {
  it('is a write-scoped tool gated on router:write and the config-store DI token', () => {
    expect(setRouterQuotaLastResortTool.name).toBe('set_router_quota_last_resort')
    expect(setRouterQuotaLastResortTool.scope).toBe('write')
    expect(setRouterQuotaLastResortTool.permission).toBe('router:write')
    expect(setRouterQuotaLastResortTool.requires.key).toBe('config.store')
  })

  it('sends the boolean through PUT /api/routers/:id and returns it', async () => {
    const router = makeRouter({ kind: 'router' })
    mockReadConfig.mockResolvedValue([router] as never)
    const request = vi.fn(async () => ({ status: 200, body: {} }))
    vi.mocked(updateConfig).mockClear()

    const res = await setRouterQuotaLastResortTool.handler({ enabled: false }, authCtx(router), { request } as never)

    expect(JSON.parse(res.content[0]!.text)).toEqual({ routerId: 'proj-1', quotaLastResort: false })
    expect(request).toHaveBeenCalledWith('PUT', '/api/routers/proj-1', { body: { quotaLastResort: false } })
    expect(updateConfig).not.toHaveBeenCalled()
  })

  it('returns the route refusal as an error', async () => {
    mockReadConfig.mockResolvedValue([makeRouter()] as never)
    const request = vi.fn(async () => ({ status: 403, body: { error: 'Forbidden' } }))
    const res = await setRouterQuotaLastResortTool.handler({ enabled: true }, authCtx(), { request } as never)
    expect(res.isError).toBe(true)
    expect(res.content[0]!.text).toContain('403')
  })

  it('refuses a non-boolean and performs no write', async () => {
    vi.mocked(updateConfig).mockClear()
    const res = await setRouterQuotaLastResortTool.handler({ enabled: 'yes' }, authCtx(), noApi)

    expect(res.isError).toBe(true)
    expect(updateConfig).not.toHaveBeenCalled()
  })

  it('refuses a router that is not of kind router, with no write', async () => {
    const router = makeRouter({ kind: 'passthrough' })
    mockReadConfig.mockResolvedValue([router] as never)

    const res = await setRouterQuotaLastResortTool.handler({ enabled: true }, authCtx(router), noApi)

    expect(res.isError).toBe(true)
    expect(res.content[0]!.text).toContain('kind router')
  })
})

describe('setRouterForwardUnreadableTool (RLY-702)', () => {
  it('sends the boolean through PUT /api/routers/:id, passthrough routers included', async () => {
    const router = makeRouter({ kind: 'passthrough' })
    mockReadConfig.mockResolvedValue([router] as never)
    const request = vi.fn(async () => ({ status: 200, body: {} }))

    const res = await setRouterForwardUnreadableTool.handler({ enabled: true }, authCtx(router), { request } as never)

    expect(JSON.parse(res.content[0]!.text)).toEqual({ routerId: 'proj-1', forwardUnreadableRequests: true })
    expect(request).toHaveBeenCalledWith('PUT', '/api/routers/proj-1', { body: { forwardUnreadableRequests: true } })
    expect(setRouterForwardUnreadableTool).toMatchObject({ scope: 'write', permission: 'router:write' })
  })

  it('refuses a non-boolean and an orchestrator, with no write', async () => {
    const router = makeRouter({ kind: 'orchestrator' })
    mockReadConfig.mockResolvedValue([router] as never)

    expect((await setRouterForwardUnreadableTool.handler({ enabled: 'yes' }, authCtx(router), noApi)).isError).toBe(true)
    const res = await setRouterForwardUnreadableTool.handler({ enabled: true }, authCtx(router), noApi)
    expect(res.content[0]!.text).toContain('kind router and passthrough')
  })
})

describe('cloneRouterTool (ROUT-1343)', () => {
  const created = { id: 'proj-2', name: 'Alpha copy', kind: 'orchestrator', token: 'sk-rt-must-not-leak' }

  it('is write-scoped and gated on router:write', () => {
    expect(cloneRouterTool.name).toBe('clone_router')
    expect(cloneRouterTool.scope).toBe('write')
    expect(cloneRouterTool.permission).toBe('router:write')
  })

  it('posts to the clone route with issueToken false and never returns a token', async () => {
    const { api, calls } = tokenApi(201, created)
    const res = await cloneRouterTool.handler({ name: 'Alpha copy' }, authCtx(), api)
    expect(calls).toEqual([{ method: 'POST', path: '/api/routers/proj-1/clone', body: { name: 'Alpha copy', issueToken: false } }])
    const out = JSON.parse(res.content[0]!.text)
    expect(out).toMatchObject({ id: 'proj-2', name: 'Alpha copy', kind: 'orchestrator' })
    expect(out.message).toContain('create_router_token')
    expect(res.content[0]!.text).not.toContain('sk-rt-')
  })

  it('omits the name by default', async () => {
    const { api, calls } = tokenApi(201, created)
    await cloneRouterTool.handler({}, authCtx(), api)
    expect(calls[0]!.body).toEqual({ issueToken: false })
  })

  it.each([[409, { error: 'router_name_taken', message: 'taken' }, '409 router_name_taken: taken'], [403, { error: 'Forbidden', message: 'Required permission: optimizers:manage' }, 'optimizers:manage']])('carries the route %i refusal', async (status, body, text) => {
    const res = await cloneRouterTool.handler({ name: 'x' }, authCtx(), tokenApi(status, body).api)
    expect(res.isError).toBe(true)
    expect(res.content[0]!.text).toContain(text)
  })

  it('refuses a router outside the token scope without calling the API', async () => {
    const res = await cloneRouterTool.handler({ routerId: 'other' }, authCtx(), noApi)
    expect(res.isError).toBe(true)
  })
})

describe('cloneExperimentTool (ROUT-1307)', () => {
  const created = { id: 'exp-2', name: 'E copy', token: 'sk-rt-must-not-leak' }

  it('is write-scoped and gated on experiments:manage', () => {
    expect(cloneExperimentTool.name).toBe('clone_experiment')
    expect(cloneExperimentTool.scope).toBe('write')
    expect(cloneExperimentTool.permission).toBe('experiments:manage')
  })

  it('posts to the clone route with issueToken false and never returns a token', async () => {
    const { api, calls } = tokenApi(201, created)
    const res = await cloneExperimentTool.handler({ experimentId: 'exp-1', name: 'E copy' }, authCtx(), api)
    expect(calls).toEqual([{ method: 'POST', path: '/api/experiments/exp-1/clone', body: { name: 'E copy', issueToken: false } }])
    expect(JSON.parse(res.content[0]!.text)).toMatchObject({ id: 'exp-2', name: 'E copy' })
    expect(res.content[0]!.text).not.toContain('sk-rt-')
    const bare = tokenApi(201, created)
    await cloneExperimentTool.handler({ experimentId: 'exp-1' }, authCtx(), bare.api)
    expect(bare.calls[0]!.body).toEqual({ issueToken: false })
  })

  it('requires experimentId and carries the route refusals', async () => {
    expect((await cloneExperimentTool.handler({}, authCtx(), noApi)).isError).toBe(true)
    const taken = await cloneExperimentTool.handler({ experimentId: 'exp-1', name: 'x' }, authCtx(), tokenApi(409, { error: 'experiment_name_taken', message: 'taken' }).api)
    expect(taken.isError).toBe(true)
    expect(taken.content[0]!.text).toBe('409 experiment_name_taken: taken')
  })
})

describe('spend limit write tools (ROUT-1367)', () => {
  const limits = [{ metric: 'cost', windowType: 'period', period: 'monthly', value: 10 }]

  it('are write tools gated on spend-groups:manage and need a scoped token', () => {
    for (const tool of [setSpendLimitTool, deleteSpendLimitTool]) {
      expect(tool).toMatchObject({ scope: 'write', permission: 'spend-groups:manage' })
      expect(toolAccess(tool, mcpAuthContext({ permissions: ['spend-groups:manage'] })).status).toBe('ok')
      expect(toolAccess(tool, mcpAuthContext({ permissions: ['spend-groups:read'] })).status).toBe('no_permission')
      expect(toolAccess(tool, mcpAuthContext({ permissions: ['spend-groups:manage'], token: TEST_MCP_TOKEN })).status).toBe('needs_scope')
    }
  })

  it('creates with POST without an id and changes with PATCH with one, keeping null', async () => {
    const created = tokenApi(201, { id: 'l1' })
    await setSpendLimitTool.handler({ userId: 'u1', limits }, authCtx(), created.api)
    expect(created.calls).toEqual([{ method: 'POST', path: '/api/spend-limits', body: { userId: 'u1', limits } }])
    const changed = tokenApi(200, { id: 'l1' })
    await setSpendLimitTool.handler({ id: 'l1', modelId: null }, authCtx(), changed.api)
    expect(changed.calls).toEqual([{ method: 'PATCH', path: '/api/spend-limits/l1', body: { modelId: null } }])
  })

  it('deletes with DELETE and confirms on the empty 204', async () => {
    const { api, calls } = tokenApi(204, '')
    const res = await deleteSpendLimitTool.handler({ id: 'l1' }, authCtx(), api)
    expect(calls).toEqual([{ method: 'DELETE', path: '/api/spend-limits/l1', body: undefined }])
    expect(JSON.parse(res.content[0]!.text)).toEqual({ id: 'l1', deleted: true })
  })

  it.each(['', '.', '..', 3])('refuses the id %j without calling the API', async (id) => {
    expect((await setSpendLimitTool.handler({ id, limits }, authCtx(), noApi)).isError).toBe(true)
    expect((await deleteSpendLimitTool.handler({ id }, authCtx(), noApi)).isError).toBe(true)
  })

  it.each([[404, 'spend_limit_not_found'], [409, 'spend_limit_duplicate'], [422, 'spend_limit_scope_invalid']])('carries the route %i %s', async (status, error) => {
    const { api } = tokenApi(status, { error, message: 'no' })
    for (const res of [await setSpendLimitTool.handler({ userId: 'u1', limits }, authCtx(), api), await deleteSpendLimitTool.handler({ id: 'l1' }, authCtx(), api)]) {
      expect(res.content[0]!.text).toBe(`${status} ${error}: no`)
      expect(res.isError).toBe(true)
    }
  })
})

describe('userId on the token tools (ROUT-1367)', () => {
  const info = { id: 't-1', tokenSnippet: 'sk-rt-x', createdAt: '2026-12-10T00:00:00.000Z', scopes: ['chat'], userId: 'u1' }

  it.each([[createRouterTokenTool, {}], [createExperimentTokenTool, { experimentId: 'exp-1' }]] as const)('%s forwards and returns it', async (tool, args) => {
    const { api, calls } = tokenApi(200, { token: MANUAL, tokenInfo: info })
    const res = await tool.handler({ ...args, userId: 'u1' }, authCtx(), api)
    expect(calls[0]!.body).toMatchObject({ userId: 'u1' })
    expect(JSON.parse(res.content[0]!.text).userId).toBe('u1')
    const unknown = await tool.handler({ ...args, userId: 'nobody' }, authCtx(), tokenApi(404, { error: 'user_not_found', message: 'User not found' }).api)
    expect(unknown.content[0]!.text).toBe('404 user_not_found: User not found')
  })
})
