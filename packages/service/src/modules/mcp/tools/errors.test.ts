import { describe, it, expect, vi } from 'vitest'
import { getRequestTool, listErrorsTool, listRequestsTool } from './requests.js'
import { apiResult } from './context.js'
import { apiError } from '../../../lib/api-error.js'
import { toolAccess } from '../access.js'
import { mcpAuthContext, TEST_MCP_ROUTER } from '../../../test-support/mcp-auth.js'

const body = {
  records: [{ id: 'r1', timestamp: 't', routerId: TEST_MCP_ROUTER.id, modelId: 'm1', outcome: 'error', errorStatus: 429, errorMessage: 'rate limited', inputTokens: 0, outputTokens: 0, latencyMs: 1 }],
  byModel: { m1: { errors: 2, errorsByStatus: { '429': 1, unknown: 1 }, calls: 5 } },
  pagination: { page: 1, totalPages: 1, totalRecords: 1 },
}
const fakeApi = (status = 200, b: unknown = body) => ({ request: vi.fn().mockResolvedValue({ status, body: b }) })

describe('apiResult with a coded error (RLY-714)', () => {
  it.each([
    [apiError('forbidden', { permission: 'router:write' }), '403 forbidden: Required permission: router:write'],
    [apiError('router_not_assigned'), '403 router_not_assigned: Router not assigned to this user'],
  ])('shows the code and the sentence: %j', (b, text) => {
    const res = apiResult({ status: 403, body: b })
    expect(res.isError).toBe(true)
    expect(res.content[0]!.text).toBe(text)
  })
})

describe('list_errors (ROUT-1098)', () => {
  it('needs report:read, like list_requests', () => {
    expect(listErrorsTool.permission).toBe('report:read')
    expect(listErrorsTool.scope).toBe('read')
    expect(toolAccess(listErrorsTool, mcpAuthContext()).status).toBe('ok')
    expect(toolAccess(listErrorsTool, mcpAuthContext({ permissions: ['router:read'] as never })).status).toBe('no_permission')
  })

  it('asks the usage route for failed calls with the status filter and returns status per record and errorsByModel', async () => {
    const api = fakeApi()
    const res = await listErrorsTool.handler({ status: [429, 'unknown'], modelIds: ['m1'] }, mcpAuthContext(), api as never)
    expect(api.request).toHaveBeenCalledWith('GET', '/api/usage', { query: expect.objectContaining({ outcome: 'error', status: '429,unknown', modelIds: 'm1' }) })
    const out = JSON.parse(res.content[0]!.text)
    expect(out.records[0]).toMatchObject({ modelId: 'm1', errorStatus: 429 })
    expect(out.errorsByModel).toEqual({ m1: { errors: 2, errorsByStatus: { '429': 1, unknown: 1 } } })
  })

  it('passes the 400 of an invalid status through and refuses a router the token cannot reach', async () => {
    const bad = await listErrorsTool.handler({ status: ['abc'] }, mcpAuthContext(), fakeApi(400, { error: 'validation_failed', message: 'Invalid status' }) as never)
    expect(bad.isError).toBe(true)
    const nope = await listErrorsTool.handler({ routerId: 'not-mine' }, mcpAuthContext(), fakeApi() as never)
    expect(nope.isError).toBe(true)
  })

  it('list_requests takes the same status filter and shows errorStatus', async () => {
    const api = fakeApi()
    const res = await listRequestsTool.handler({ status: [503] }, mcpAuthContext(), api as never)
    expect(api.request).toHaveBeenCalledWith('GET', '/api/usage', { query: expect.objectContaining({ status: '503' }) })
    expect(JSON.parse(res.content[0]!.text).records[0].errorStatus).toBe(429)
  })

  it.each([['503', '503'], [503, '503'], ['429,503', '429,503']] as const)('a scalar status %j is read like the API reads it, not dropped', async (given, sent) => {
    const api = fakeApi()
    await listRequestsTool.handler({ status: given }, mcpAuthContext(), api as never)
    expect(api.request).toHaveBeenCalledWith('GET', '/api/usage', { query: expect.objectContaining({ status: sent }) })
    const e = fakeApi()
    await listErrorsTool.handler({ status: given }, mcpAuthContext(), e as never)
    expect(e.request).toHaveBeenCalledWith('GET', '/api/usage', { query: expect.objectContaining({ status: sent }) })
  })
})

describe('list_requests: reasoning fields (ROUT-1330)', () => {
  const rec = { id: 'r1', timestamp: 't', routerId: TEST_MCP_ROUTER.id, modelId: 'm1', outcome: 'success', inputTokens: 1, outputTokens: 40, latencyMs: 9000 }
  const list = async (records: object[]) => JSON.parse((await listRequestsTool.handler({}, mcpAuthContext(), fakeApi(200, { ...body, records }) as never)).content[0]!.text).records
  it('shows reasoningTokens, its source and answerTtftMs next to ttftMs; null when not measured, never 0', async () => {
    const [full, old] = await list([
      { ...rec, ttftMs: 100, outputChunks: 9, answerTtftMs: 3000, reasoningTokens: 30, reasoningTokensSource: 'estimate' },
      { ...rec, id: 'r2', ttftMs: 100, outputChunks: 9 },
    ])
    expect(full).toMatchObject({ ttftMs: 100, answerTtftMs: 3000, reasoningTokens: 30, reasoningTokensSource: 'estimate' })
    expect(old).toMatchObject({ ttftMs: 100, answerTtftMs: null, reasoningTokens: null, reasoningTokensSource: null })
  })
  it('shows the user of the token, and no field for a call without one (ROUT-1359)', async () => {
    const [assigned, none] = await list([{ ...rec, tokenId: 't1', userId: 'dev' }, { ...rec, id: 'r2' }])
    expect(assigned).toMatchObject({ tokenId: 't1', userId: 'dev' })
    expect(none).not.toHaveProperty('userId')
  })
  it('a token without report:read is refused (list_requests and get_call)', async () => {
    const { getCallTool } = await import('./read.js')
    const noReport = mcpAuthContext({ permissions: ['router:read'] as never })
    expect(toolAccess(listRequestsTool, noReport).status).toBe('no_permission')
    expect(toolAccess(getCallTool, noReport).status).toBe('no_permission')
    expect(toolAccess(getCallTool, mcpAuthContext()).status).toBe('ok')
  })
})

describe('routing memory on the requests (ROUT-1301)', () => {
  const memory = { turn: 3, loggedTurns: 2, state: 'continued' }
  const rec = { id: 'r1', timestamp: 't', routerId: TEST_MCP_ROUTER.id, modelId: 'm1', callType: 'routing', outcome: 'success', inputTokens: 1, outputTokens: 4, latencyMs: 9 }
  it('list_requests shows routingMemory on the record that has it, and no field on one that does not', async () => {
    const api = fakeApi(200, { ...body, records: [{ ...rec, routingMemory: memory }, { ...rec, id: 'r2' }] })
    const [withMemory, without] = JSON.parse((await listRequestsTool.handler({}, mcpAuthContext(), api as never)).content[0]!.text).records
    expect(withMemory.routingMemory).toEqual(memory)
    expect(without).not.toHaveProperty('routingMemory')
  })
  it('get_request returns it on the record and on the timeline event', async () => {
    const api = { request: vi.fn(async (_m: string, path: string) => path.startsWith('/api/usage/')
      ? { status: 200, body: { ...rec, routingMemory: memory, traceId: 'tr1' } }
      : { status: 200, body: { traceId: 'tr1', events: [{ recordId: 'r1', kind: 'routing', routingMemory: memory }] } }) }
    const out = JSON.parse((await getRequestTool.handler({ id: 'r1' }, mcpAuthContext(), api as never)).content[0]!.text)
    expect(JSON.stringify(out)).toContain('"routingMemory":{"turn":3,"loggedTurns":2,"state":"continued"}')
    expect(JSON.stringify(out).split('"routingMemory"').length - 1).toBe(2)
  })
  it('both tools need report:read', () => {
    const noReport = mcpAuthContext({ permissions: ['router:read'] as never })
    expect(toolAccess(listRequestsTool, noReport).status).toBe('no_permission')
    expect(toolAccess(getRequestTool, noReport).status).toBe('no_permission')
    expect(toolAccess(getRequestTool, mcpAuthContext()).status).toBe('ok')
  })
})
