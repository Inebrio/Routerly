import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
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
import { toolAccess } from '../access.js'
import { beginConversationTurn, resetConversationCache, settleConversationTurn, conversationCacheWritten } from '../../routing/conversationCache.js'
import { splitModelsIntoInstancesConnections } from '../../../test-support/effective-models.js'
import { mcpAuthContext, noApi } from '../../../test-support/mcp-auth.js'
import type { ModelConfig, RouterConfig } from '@routerly/shared'
import { InMemoryResilienceStore } from '../../resilience/store.js'
import { setResilienceStore } from '../../resilience/index.js'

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

  describe('with tokenId (ROUT-1267)', () => {
    const T = { id: 'tok-T', token: 'secret-T', createdAt: '2026-01-01T00:00:00Z' }
    const withToken: RouterConfig = { ...router, tokens: [T as never] }
    const remember = async () => {
      const t1 = beginConversationTurn('rprev', 'tok-T', undefined, { messages: messages.slice(0, 1) } as never)!
      t1.persist = true
      settleConversationTurn(t1, { model: 'a', cacheTokens: 100_000, compacted: false })
      await conversationCacheWritten()
      return JSON.stringify(beginConversationTurn('rprev', 'tok-T', undefined, { messages } as never))
    }
    type Out = { models: { model: string }[]; trace: { message: string; details: Record<string, unknown> }[] }

    it('reads the memory of the calls made with that token, shows kept, and writes nothing', async () => {
      const before = await remember()
      const res = await routePreviewTool.handler({ messages, tokenId: 'tok-T' }, mcpAuthContext({ routers: [withToken] }), noApi)
      const out = JSON.parse(res.content[0]!.text) as Out
      expect(out.models[0]!.model).toBe('a')
      expect(out.trace.find(t => t.message === 'router:cache-affinity')!.details).toMatchObject({ note: 'kept', model: 'a' })
      expect(out.trace.find(t => t.message === 'router:result')!.details).toMatchObject({ note: 'cache_affinity_kept' })
      expect(res.content[0]!.text).not.toContain('secret-T')
      expect(JSON.stringify(beginConversationTurn('rprev', 'tok-T', undefined, { messages } as never))).toBe(before)
    })

    it('without tokenId the same conversation has no state', async () => {
      await remember()
      const res = await routePreviewTool.handler({ messages }, mcpAuthContext({ routers: [withToken] }), noApi)
      const out = JSON.parse(res.content[0]!.text) as Out
      expect(out.trace.find(t => t.message === 'router:cache-affinity')!.details).toMatchObject({ note: 'not_applied', reason: 'no_state' })
    })

    it('rejects a token of another router, and an expired one, with no preview', async () => {
      const other: RouterConfig = { ...router, id: 'other', tokens: [{ ...T, id: 'tok-O' } as never] }
      const ctx = mcpAuthContext({ routers: [withToken, other] })
      const res = await routePreviewTool.handler({ routerId: 'rprev', messages, tokenId: 'tok-O' }, ctx, noApi)
      expect(res.isError).toBe(true)
      expect(res.content[0]!.text).toBe('tokenId is not a token of this router')
      const expired: RouterConfig = { ...router, tokens: [{ ...T, expiresAt: '2020-01-01T00:00:00Z' } as never] }
      const r2 = await routePreviewTool.handler({ messages, tokenId: 'tok-T' }, mcpAuthContext({ routers: [expired] }), noApi)
      expect(r2.isError).toBe(true)
    })

    it('stays read-only: router:read permission, read scope; a token without router:read does not get it', () => {
      expect(routePreviewTool.permission).toBe('router:read')
      expect(routePreviewTool.scope).toBe('read')
      expect(toolAccess(routePreviewTool as never, mcpAuthContext()).status).toBe('ok')
      expect(toolAccess(routePreviewTool as never, mcpAuthContext({ permissions: ['model:read'] as never })).status).toBe('no_permission')
    })
  })
})

describe('route_preview and a declared provider pause (ROUT-1089)', () => {
  const plain: RouterConfig = { ...router, policies: [{ type: 'cheapest', enabled: true }] }
  afterEach(() => setResilienceStore(undefined))

  it('refuses with the provider limit when every model is paused, and spends no probe', async () => {
    const store = new InMemoryResilienceStore()
    setResilienceStore(store)
    for (const id of ['conn-a', 'conn-b']) store.record({ level: 'connection', id }, { category: 'quota', resetAt: Date.now() + 3_600_000, origin: 'provider', window: 'unified-7d', reason: 'provider-limit' })
    const before = JSON.stringify(store.snapshot().entries)

    const res = await routePreviewTool.handler({ messages }, mcpAuthContext({ routers: [plain] }), noApi)
    const out = JSON.parse(res.content[0]!.text) as { models: unknown[]; refused: string; providerLimitPaused: { retryAfter: number; paused: { connection: string; window?: string }[] } }
    expect(out.models).toEqual([])
    expect(out.refused).toMatch(/^Provider usage limit reached on connections "a" \(window unified-7d, resets at .+Z\), "b"/)
    expect(out.providerLimitPaused.paused.map(p => p.connection)).toEqual(['a', 'b'])
    expect(out.providerLimitPaused.retryAfter).toBeGreaterThan(3500)
    expect(JSON.stringify(store.snapshot().entries)).toBe(before)
  })

  it('previews the model of the other connection when one connection is paused', async () => {
    const store = new InMemoryResilienceStore()
    setResilienceStore(store)
    store.record({ level: 'connection', id: 'conn-b' }, { category: 'quota', retryAfterMs: 60_000 })
    const res = await routePreviewTool.handler({ messages }, mcpAuthContext({ routers: [plain] }), noApi)
    const out = JSON.parse(res.content[0]!.text) as { models: { model: string }[] }
    expect(out.models.map(m => m.model)).toEqual(['a'])
  })
})
