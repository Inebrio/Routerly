import { describe, it, expect, vi } from 'vitest'
import { listErrorsTool, listRequestsTool } from './requests.js'
import { toolAccess } from '../access.js'
import { mcpAuthContext, TEST_MCP_ROUTER } from '../../../test-support/mcp-auth.js'

const body = {
  records: [{ id: 'r1', timestamp: 't', routerId: TEST_MCP_ROUTER.id, modelId: 'm1', outcome: 'error', errorStatus: 429, errorMessage: 'rate limited', inputTokens: 0, outputTokens: 0, latencyMs: 1 }],
  byModel: { m1: { errors: 2, errorsByStatus: { '429': 1, unknown: 1 }, calls: 5 } },
  pagination: { page: 1, totalPages: 1, totalRecords: 1 },
}
const fakeApi = (status = 200, b: unknown = body) => ({ request: vi.fn().mockResolvedValue({ status, body: b }) })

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
