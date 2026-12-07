import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CONFIG_PATHS } from '../../../lib/paths.js'

// route_preview with the real router and the real conversation cache (ROUT-1214): it shows the held model, and writes nothing.
vi.mock('../../config/loader.js', () => ({ readConfig: vi.fn() }))
vi.mock('../../budget/budget.js', () => ({ isAllowed: vi.fn(), getViolatedLimits: vi.fn(), getLimitUsageSnapshot: vi.fn(), getConnectionQuotaWindows: vi.fn() }))

import { readConfig } from '../../config/loader.js'
import { isAllowed, getViolatedLimits } from '../../budget/budget.js'
import { routePreviewTool } from './read.js'
import { beginConversationTurn, resetConversationCache, settleConversationTurn, conversationCacheWritten } from '../../routing/conversationCache.js'
import { splitModelsIntoInstancesConnections } from '../../../test-support/effective-models.js'
import { mcpAuthContext, noApi } from '../../../test-support/mcp-auth.js'
import type { ModelConfig, RouterConfig } from '@routerly/shared'

const cost = { inputPerMillion: 3, outputPerMillion: 15, cachePerMillion: 0.3, cacheWritePerMillion: 3.75 }
const model = (id: string, f: number): ModelConfig => ({ id, name: id, provider: 'anthropic', endpoint: 'https://api.anthropic.com/v1', cost: Object.fromEntries(Object.entries(cost).map(([k, v]) => [k, v * f])) as never, contextWindow: 200_000 })
const router: RouterConfig = {
  id: 'rprev', name: 'Prev', tokens: [], members: [], models: [{ modelId: 'a' }, { modelId: 'b' }],
  policies: [{ type: 'inertia', enabled: true, config: { mode: 'always' } }, { type: 'cheapest', enabled: true }],
}
const messages = [{ role: 'user', content: 'task one' }, { role: 'assistant', content: 'done' }, { role: 'user', content: 'task two' }]

beforeEach(async () => {
  vi.clearAllMocks(); resetConversationCache()
  vi.spyOn(CONFIG_PATHS, 'conversationCache', 'get').mockReturnValue(join(await mkdtemp(join(tmpdir(), 'cc-')), 'conversation-cache.json'))
  const { instances, connections } = splitModelsIntoInstancesConnections([model('a', 1), model('b', 0.1)])
  vi.mocked(readConfig).mockImplementation(async (key: string) => (key === 'connections' ? connections : key === 'instances' ? instances : []) as never)
  vi.mocked(isAllowed).mockResolvedValue(true)
  vi.mocked(getViolatedLimits).mockResolvedValue([])
})

describe('route_preview and inertia always (ROUT-1214)', () => {
  it('shows the held model and the entry that says why, and does not change what the conversation remembers', async () => {
    const t1 = beginConversationTurn('rprev', undefined, undefined, { messages: messages.slice(0, 1) } as never)!
    t1.persist = true
    settleConversationTurn(t1, { model: 'a', cacheTokens: 100_000, compacted: false })
    await conversationCacheWritten()
    const before = JSON.stringify(beginConversationTurn('rprev', undefined, undefined, { messages } as never))

    const res = await routePreviewTool.handler({ messages }, mcpAuthContext({ routers: [router] }), noApi)
    const out = JSON.parse(res.content[0]!.text) as { models: { model: string }[]; trace: { message: string; details: Record<string, unknown> }[] }
    expect(out.models.map(m => m.model)).toEqual(['a', 'b'])
    expect(out.trace.find(t => t.message === 'router:cache-affinity')!.details).toMatchObject({ note: 'kept', model: 'a' })
    expect(out.trace.find(t => t.message === 'router:result')!.details).toMatchObject({ note: 'cache_affinity_kept' })

    expect(JSON.stringify(beginConversationTurn('rprev', undefined, undefined, { messages } as never))).toBe(before)
  })

  it('a preview of a conversation nothing is remembered about is scored as usual', async () => {
    const res = await routePreviewTool.handler({ messages }, mcpAuthContext({ routers: [router] }), noApi)
    const out = JSON.parse(res.content[0]!.text) as { models: { model: string }[]; trace: { message: string; details: Record<string, unknown> }[] }
    expect(out.trace.find(t => t.message === 'router:cache-affinity')!.details).toMatchObject({ note: 'not_applied', reason: 'no_state' })
    expect(out.models[0]!.model).toBe('b')
  })
})
