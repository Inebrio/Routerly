/**
 * Cache accounting lane by lane (ROUT-1135): real adapters, lanes, executor and
 * tracker against the official provider mocks. Only the config files are stubbed.
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest'
import Fastify from 'fastify'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ModelConfig, UsageRecord } from '@routerly/shared'

const stored: UsageRecord[] = []
vi.mock('../config/loader.js', () => ({
  readConfig: vi.fn(async (name: string) => (name === 'usage' ? stored : name === 'settings' ? {} : [])),
  appendUsageRecord: vi.fn(async (r: UsageRecord) => { stored.push(r) }),
  appendUsageRecords: vi.fn(async (rs: UsageRecord[]) => { stored.push(...rs) }),
  getOrCreateSecret: vi.fn(async () => 'd'.repeat(64)),
}))
vi.mock('../notifications/emitter.js', () => ({ emitEvent: vi.fn().mockResolvedValue(undefined) }))

import { llmChat, llmStream } from '../reverse-proxy/execute.js'
import { forwardAnthropicApiKey, forwardAnthropicOAuth } from '../reverse-proxy/lanes/oauthForward.js'
import { streamOpenAIOAuthChunks, chunksToChatResponse } from '../reverse-proxy/lanes/openaiOAuthForward.js'

const mocksPath = new URL('../../../../../tools/provider-mocks/index.mjs', import.meta.url).pathname
let mocks: { url: string; close(): Promise<void> }
let dir: string
let authFile: string
beforeAll(async () => {
  const { startMocks } = await import(mocksPath)
  mocks = await startMocks()
  dir = await mkdtemp(join(tmpdir(), 'rout1135-'))
  authFile = join(dir, 'auth.json')
  await writeFile(authFile, JSON.stringify({ tokens: { access_token: 'mock-ok', refresh_token: 'mock-r', account_id: 'a' } }))
})
afterAll(async () => { await mocks.close(); await rm(dir, { recursive: true, force: true }) })
afterEach(() => { stored.length = 0 })

const cost = { inputPerMillion: 10, outputPerMillion: 20, cachePerMillion: 1, cacheWritePerMillion: 12 }
const model = (provider: string, upstream: string, extra: Record<string, unknown> = {}) => ({
  id: `${provider}/${upstream}`, name: upstream, provider, upstreamModelId: upstream, endpoint: mocks.url, apiKey: 'mock-ok', cost, ...extra,
}) as unknown as ModelConfig
const ctx = (m: ModelConfig) => ({
  routerId: 'r1', router: { id: 'r1', name: 'r1', tokens: [], members: [], models: [{ modelId: m.id }], policies: [] }, callType: 'completion' as const, taskId: 'task-1',
}) as never
const request = { messages: [{ role: 'user', content: 'hi' }] } as never

async function call(m: ModelConfig, stream: boolean): Promise<UsageRecord> {
  if (stream) {
    const res = await llmStream(request, m, ctx(m))
    for await (const _ of res.chunks) { /* drain */ }
  } else {
    await llmChat(request, m, ctx(m))
  }
  expect(stored).toHaveLength(1)
  return stored.pop()!
}

/** 100 outside the cache, 600 read, 300 written, 5 out, at the rates above. */
const FULL = { inputTokens: 1000, outputTokens: 5, cachedInputTokens: 600, cacheCreationInputTokens: 300 }
const FULL_COST = (100 * 10 + 600 * 1 + 300 * 12 + 5 * 20) / 1_000_000

describe('Anthropic, adapter lane', () => {
  for (const stream of [false, true]) {
    const lane = stream ? 'stream' : 'non-stream'
    it(`${lane}: reads, writes and their cost are what the provider reported`, async () => {
      const r = await call(model('anthropic', 'claude-cache'), stream)
      expect(r).toMatchObject({ ...FULL, taskId: 'task-1' })
      expect(r.cost).toBeCloseTo(FULL_COST, 9)
    })
    it(`${lane}: a reported 0 is saved as 0`, async () => {
      const r = await call(model('anthropic', 'claude-cache-zero'), stream)
      expect(r.cachedInputTokens).toBe(0)
      expect(r.cacheCreationInputTokens).toBe(0)
    })
    it(`${lane}: without cache fields both stay absent`, async () => {
      const r = await call(model('anthropic', 'claude-cache-none'), stream)
      expect(r).not.toHaveProperty('cachedInputTokens')
      expect(r).not.toHaveProperty('cacheCreationInputTokens')
    })
  }
})

describe('OpenAI-compatible providers', () => {
  const compat = (upstream: string) => model('custom', upstream, { endpoint: `${mocks.url}/v1` })
  for (const stream of [false, true]) {
    const lane = stream ? 'stream' : 'non-stream'
    it(`${lane}: OpenAI cached_tokens are reads, writes stay absent`, async () => {
      const r = await call(compat('usage-1000-600'), stream)
      expect(r.cachedInputTokens).toBe(600)
      expect(r).not.toHaveProperty('cacheCreationInputTokens')
    })
    it(`${lane}: DeepSeek prompt_cache_hit_tokens are reads and are priced as such`, async () => {
      const r = await call(compat('cache-deepseek'), stream)
      expect(r.cachedInputTokens).toBe(600)
      expect(r).not.toHaveProperty('cacheCreationInputTokens')
      expect(r.cost).toBeCloseTo((400 * 10 + 600 * 1 + 5 * 20) / 1_000_000, 9)
    })
    it(`${lane}: a provider without cache data leaves both absent`, async () => {
      const r = await call(compat('plain'), stream)
      expect(r).not.toHaveProperty('cachedInputTokens')
      expect(r).not.toHaveProperty('cacheCreationInputTokens')
    })
  }
})

describe('Bedrock Converse', () => {
  const bedrock = (upstream: string) => model('bedrock', upstream, { awsAccessKeyId: 'mock-ok', awsSecretAccessKey: 's' })
  for (const stream of [false, true]) {
    const lane = stream ? 'stream' : 'non-stream'
    it(`${lane}: cache tokens are added to the input count`, async () => {
      const r = await call(bedrock('claude-cache'), stream)
      expect(r).toMatchObject(FULL)
      expect(r.cost).toBeCloseTo(FULL_COST, 9)
    })
    it(`${lane}: a model that reports none leaves both absent`, async () => {
      const r = await call(bedrock('claude-plain'), stream)
      expect(r.inputTokens).toBe(7)
      expect(r).not.toHaveProperty('cachedInputTokens')
    })
  }
})

describe('verbatim Anthropic lanes', () => {
  async function forward(lane: typeof forwardAnthropicApiKey, m: ModelConfig, stream: boolean): Promise<UsageRecord> {
    const app = Fastify({ logger: false })
    app.post('/v1/messages', async (req, reply) => {
      ;(req as unknown as { router: unknown }).router = { id: 'r1' }
      return lane(req, reply, m, { attribution: { routerId: 'r1', token: undefined, taskId: 'task-2' }, trace: { traceId: 'none' } })
    })
    const res = await app.inject({ method: 'POST', url: '/v1/messages', payload: { model: 'x', max_tokens: 10, stream, messages: [{ role: 'user', content: 'hi' }] } })
    expect(res.statusCode).toBe(200)
    await vi.waitFor(() => expect(stored).toHaveLength(1))
    await app.close()
    return stored.pop()!
  }
  for (const [name, lane, provider] of [['API key', forwardAnthropicApiKey, 'anthropic'], ['OAuth', forwardAnthropicOAuth, 'anthropic-oauth']] as const) {
    for (const stream of [false, true]) {
      it(`${name}, ${stream ? 'stream' : 'non-stream'}: values saved, zeros included`, async () => {
        const full = await forward(lane, model(provider, 'claude-cache'), stream)
        expect(full).toMatchObject({ ...FULL, taskId: 'task-2' })
        expect(full.cost).toBeCloseTo(FULL_COST, 9)
        const zero = await forward(lane, model(provider, 'claude-cache-zero'), stream)
        expect(zero.cachedInputTokens).toBe(0)
        expect(zero.cacheCreationInputTokens).toBe(0)
        const none = await forward(lane, model(provider, 'claude-cache-none'), stream)
        expect(none).not.toHaveProperty('cachedInputTokens')
        expect(none).not.toHaveProperty('cacheCreationInputTokens')
      })
    }
  }
})

describe('openai-oauth (Codex backend)', () => {
  it('saves the cached reads, prices them and keeps them in the collapsed answer', async () => {
    const m = model('openai-oauth', 'gpt-cache', { authFilePath: authFile })
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never
    const res = await chunksToChatResponse(streamOpenAIOAuthChunks({ messages: [{ role: 'user', content: 'hi' }] }, m, log, { traceId: 'none', attribution: { routerId: 'r1', token: undefined, taskId: 'task-3' } }), m.id)
    expect(res.usage?.prompt_tokens_details?.cached_tokens).toBe(600)
    await vi.waitFor(() => expect(stored).toHaveLength(1))
    expect(stored[0]).toMatchObject({ inputTokens: 1000, cachedInputTokens: 600, taskId: 'task-3' })
    expect(stored[0]).not.toHaveProperty('cacheCreationInputTokens')
    expect(stored[0]!.cost).toBeCloseTo((400 * 10 + 600 * 1 + 5 * 20) / 1_000_000, 9)
  })
})
