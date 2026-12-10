import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import type { ModelConfig } from '@routerly/shared'
import { buildOpenAIOAuthHeaders, streamOpenAIOAuthChunks, resolveCodexToken, chunksToChatResponse, resolveOpenAICodexAuth, buildCodexPayload } from './openaiOAuthForward.js'
import { UNTRACKED, type UsageAttribution } from '../attribution.js'

vi.mock('../../config/loader.js', () => ({ getOrCreateSecret: vi.fn().mockResolvedValue('d'.repeat(64)), readConfig: vi.fn().mockResolvedValue([]) }))
vi.mock('../../usage/tracker.js', () => ({ trackUsage: vi.fn().mockResolvedValue(undefined) }))
import { trackUsage } from '../../usage/tracker.js'
const mockTrackUsage = vi.mocked(trackUsage)
vi.mock('../execute.js', async (orig) => ({ ...(await orig<typeof import('../execute.js')>()), handleProviderResult: vi.fn() }))
import { handleProviderResult } from '../execute.js'
const mockHealth = vi.mocked(handleProviderResult)

afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const ACCOUNT_ID = 'acct_test123'
const ACCESS_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.' + Buffer.from(
  JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 7200 }),
).toString('base64url') + '.sig'

const EXPIRED_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.' + Buffer.from(
  JSON.stringify({ exp: Math.floor(Date.now() / 1000) - 60 }),
).toString('base64url') + '.sig'

const FRESH_TOKEN = 'fresh_access_token'
const REFRESH_TOKEN = 'refresh_tok'

const FAKE_AUTH_JSON = JSON.stringify({
  auth_mode: 'chatgpt',
  tokens: {
    access_token: ACCESS_TOKEN,
    refresh_token: REFRESH_TOKEN,
    account_id: ACCOUNT_ID,
  },
  last_refresh: new Date().toISOString(),
})

const EXPIRED_AUTH_JSON = JSON.stringify({
  auth_mode: 'chatgpt',
  tokens: {
    access_token: EXPIRED_TOKEN,
    refresh_token: REFRESH_TOKEN,
    account_id: ACCOUNT_ID,
  },
  last_refresh: '2026-01-01T00:00:00.000Z',
})

vi.mock('node:fs/promises', () => ({
  readFile: vi.fn(),
  writeFile: vi.fn(),
}))

import * as fs from 'node:fs/promises'

const oauthModel = {
  id: 'gpt-4o',
  name: 'GPT-4o (Plus subscription)',
  provider: 'openai-oauth',
  endpoint: 'https://chatgpt.com',
  authFilePath: '/tmp/fake-auth.json',
  cost: { inputPerMillion: 0, outputPerMillion: 0 },
} as unknown as ModelConfig

function makeLog() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any
}

// ─── resolveCodexToken ────────────────────────────────────────────────────────

describe('resolveCodexToken', () => {
  it('missing auth file: user-facing error without path, classified auth', async () => {
    const enoent = Object.assign(new Error("ENOENT: no such file or directory, open '/srv/secret/.codex/auth.json'"), { code: 'ENOENT' })
    vi.mocked(fs.readFile).mockRejectedValue(enoent)
    const err = await resolveCodexToken('/srv/secret/.codex/auth.json', makeLog()).catch((e) => e)
    expect(err.name).toBe('OpenAIOAuthCredentialError')
    expect(err.message).toContain('Reconnect the account')
    expect(err.message).not.toContain('/srv')
    const { classifyUpstreamError } = await import('../../resilience/classifier.js')
    expect(classifyUpstreamError(err, undefined).category).toBe('auth')
  })

  it('returns access_token and account_id from auth.json', async () => {
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)

    const result = await resolveCodexToken('/tmp/fake-auth.json', makeLog())
    expect(result.accessToken).toBe(ACCESS_TOKEN)
    expect(result.accountId).toBe(ACCOUNT_ID)
  })

  it('refreshes token when expired and saves updated file', async () => {
    vi.mocked(fs.readFile).mockResolvedValue(EXPIRED_AUTH_JSON as any)
    vi.mocked(fs.writeFile).mockResolvedValue(undefined)

    const mockFetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ access_token: FRESH_TOKEN, refresh_token: 'new_refresh' }),
    })
    vi.stubGlobal('fetch', mockFetchImpl)

    const result = await resolveCodexToken('/tmp/fake-auth.json', makeLog())
    expect(result.accessToken).toBe(FRESH_TOKEN)

    const [url, init] = mockFetchImpl.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://auth.openai.com/oauth/token')
    expect(init.method).toBe('POST')
    expect((init.body as string)).toContain('grant_type=refresh_token')
    expect((init.body as string)).toContain('app_EMoamEEZ73f0CkXaXp7hrann')
    expect(fs.writeFile).toHaveBeenCalled()
  })

  it('continues with old token if refresh fails', async () => {
    vi.mocked(fs.readFile).mockResolvedValue(EXPIRED_AUTH_JSON as any)
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network')))

    const log = makeLog()
    const result = await resolveCodexToken('/tmp/fake-auth.json', log)
    expect(result.accessToken).toBe(EXPIRED_TOKEN)
    expect(log.warn).toHaveBeenCalled()
  })
})

// ─── buildOpenAIOAuthHeaders ──────────────────────────────────────────────────

describe('buildOpenAIOAuthHeaders', () => {
  it('injects Authorization: Bearer with the access token', () => {
    const h = buildOpenAIOAuthHeaders(ACCESS_TOKEN, ACCOUNT_ID, { authorization: 'Bearer rly-token' })
    expect(h['authorization']).toBe(`Bearer ${ACCESS_TOKEN}`)
  })

  it('sets originator to codex_cli_rs', () => {
    const h = buildOpenAIOAuthHeaders(ACCESS_TOKEN, ACCOUNT_ID, {})
    expect(h['originator']).toBe('codex_cli_rs')
  })

  it('sets OpenAI-Beta to responses=experimental', () => {
    const h = buildOpenAIOAuthHeaders(ACCESS_TOKEN, ACCOUNT_ID, {})
    expect(h['openai-beta']).toBe('responses=experimental')
  })

  it('sets chatgpt-account-id from the provided accountId', () => {
    const h = buildOpenAIOAuthHeaders(ACCESS_TOKEN, ACCOUNT_ID, {})
    expect(h['chatgpt-account-id']).toBe(ACCOUNT_ID)
  })

  it('omits chatgpt-account-id when accountId is empty', () => {
    const h = buildOpenAIOAuthHeaders(ACCESS_TOKEN, '', {})
    expect(h['chatgpt-account-id']).toBeUndefined()
  })

  it('drops hop-by-hop and inbound auth headers', () => {
    const h = buildOpenAIOAuthHeaders(ACCESS_TOKEN, ACCOUNT_ID, {
      host: 'localhost:3000',
      'content-length': '42',
      connection: 'keep-alive',
      'transfer-encoding': 'chunked',
      authorization: 'Bearer rly-token',
    })
    expect(h['host']).toBeUndefined()
    expect(h['content-length']).toBeUndefined()
    expect(h['connection']).toBeUndefined()
    expect(h['transfer-encoding']).toBeUndefined()
  })

  it('does not set Anthropic-specific headers', () => {
    const h = buildOpenAIOAuthHeaders(ACCESS_TOKEN, ACCOUNT_ID, {})
    expect(h['anthropic-beta']).toBeUndefined()
    expect(h['anthropic-dangerous-direct-browser-access']).toBeUndefined()
    expect(h['anthropic-version']).toBeUndefined()
  })

  it('skips headers with undefined value (line 131 if branch=0)', async () => {
    // value === undefined → continue (branch=0 = condition true → skip)
    const h = buildOpenAIOAuthHeaders(ACCESS_TOKEN, ACCOUNT_ID, {
      'x-custom': 'keep',
      'x-maybe': undefined,
    })
    expect(h['x-custom']).toBe('keep')
    expect(h['x-maybe']).toBeUndefined()
  })
})

// ─── the stream as SSE bytes ───────────────────────────────────────────────────

const mockFetch = vi.fn()

beforeEach(() => {
  vi.stubGlobal('fetch', mockFetch)
})

function makeRaw() {
  const chunks: string[] = []
  return {
    write: vi.fn((chunk: string) => { chunks.push(chunk) }),
    chunks,
  }
}

function makeReadableStream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(ctrl) {
      ctrl.enqueue(new TextEncoder().encode(text))
      ctrl.close()
    },
  })
}

/** Writes the stream as the chat lane's egress frames it, so a test can read it as bytes. */
async function writeAsSSE(raw: { write: (s: string) => void }, body: Record<string, unknown>, model: Parameters<typeof streamOpenAIOAuthChunks>[1], log: Parameters<typeof streamOpenAIOAuthChunks>[2], traceId: string, routerId: string, pii?: Parameters<typeof streamOpenAIOAuthChunks>[3]['pii']): Promise<void> {
  try {
    for await (const chunk of streamOpenAIOAuthChunks(body, model, log, { traceId, attribution: { routerId, token: undefined }, pii })) {
      raw.write(`data: ${JSON.stringify(chunk)}\n\n`)
    }
  } catch (err) {
    log.error({ err, traceId }, 'openai-oauth stream failed')
  }
  raw.write('data: [DONE]\n\n')
}

describe('streamOpenAIOAuthChunks', () => {
  it('loads token from auth file and converts Responses API SSE to chat completion format', async () => {
    const upstreamSSE = [
      'event: response.created',
      'data: {"type":"response.created"}',
      '',
      'event: response.output_text.delta',
      'data: {"type":"response.output_text.delta","delta":"Hello!","output_index":0,"content_index":0}',
      '',
      'event: response.completed',
      'data: {"type":"response.completed"}',
      '',
    ].join('\n')

    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    mockFetch.mockResolvedValue({ ok: true, status: 200, body: makeReadableStream(upstreamSSE) })

    const raw = makeRaw()
    const body = { messages: [{ role: 'user', content: 'Hello' }] }
    await writeAsSSE(raw as any, body, oauthModel, makeLog(), 'trace-1', 'proj-1')

    const upstreamCall = mockFetch.mock.calls.find((c) => (c[0] as string).includes('chatgpt.com'))
    expect(upstreamCall).toBeDefined()
    const [url, init] = upstreamCall as [string, RequestInit]
    expect(url).toBe('https://chatgpt.com/backend-api/codex/responses')
    expect(init.method).toBe('POST')

    const sentBody = JSON.parse(init.body as string)
    expect(sentBody.input).toEqual([{ type: 'message', role: 'user', content: 'Hello' }])
    expect(sentBody.stream).toBe(true)
    expect(sentBody.store).toBe(false)
    expect(sentBody.instructions).toBe('')

    const joined = raw.chunks.join('')
    expect(joined).toContain('"content":"Hello!"')
    expect(raw.chunks.at(-1)).toBe('data: [DONE]\n\n')
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ routerId: 'proj-1', outcome: 'success' }))
  })

  it('extracts instructions from system message and excludes it from input', async () => {
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    mockFetch.mockResolvedValue({ ok: true, status: 200, body: makeReadableStream('') })

    const raw = makeRaw()
    const body = {
      messages: [
        { role: 'system', content: 'You are helpful.' },
        { role: 'user', content: 'Hi' },
      ],
    }
    await writeAsSSE(raw as any, body, oauthModel, makeLog(), 'trace-2', 'proj-1')

    const upstreamCall = mockFetch.mock.calls.find((c) => (c[0] as string).includes('chatgpt.com'))
    const sentBody = JSON.parse((upstreamCall as [string, RequestInit])[1].body as string)
    expect(sentBody.instructions).toBe('You are helpful.')
    expect(sentBody.input).toEqual([{ type: 'message', role: 'user', content: 'Hi' }])
  })

  it('injects required auth headers in the upstream request', async () => {
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    mockFetch.mockResolvedValue({ ok: true, status: 200, body: makeReadableStream('') })

    const raw = makeRaw()
    await writeAsSSE(raw as any, {}, oauthModel, makeLog(), 'trace-3', 'proj-1')

    const upstreamCall = mockFetch.mock.calls.find((c) => (c[0] as string).includes('chatgpt.com'))
    const headers = (upstreamCall as [string, { headers: Record<string, string> }])[1].headers
    expect(headers['authorization']).toBe(`Bearer ${ACCESS_TOKEN}`)
    expect(headers['originator']).toBe('codex_cli_rs')
    expect(headers['openai-beta']).toBe('responses=experimental')
    expect(headers['chatgpt-account-id']).toBe(ACCOUNT_ID)
  })

  it('writes [DONE] and logs on upstream error status', async () => {
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    mockFetch.mockResolvedValue({ ok: false, status: 403, text: async () => 'Forbidden', body: null })

    const raw = makeRaw()
    const log = makeLog()
    await writeAsSSE(raw as any, {}, oauthModel, log, 'trace-4', 'proj-1')

    expect(raw.chunks.at(-1)).toBe('data: [DONE]\n\n')
    expect(log.error).toHaveBeenCalled()
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ routerId: 'proj-1', outcome: 'error' }))
  })

  it('handles upstream.text() rejection gracefully (error body unreadable)', async () => {
    // upstream is !ok, and text() throws → .catch(() => '') fires, errBody becomes ''
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    mockFetch.mockResolvedValue({ ok: false, status: 503, text: async () => { throw new Error('body read error') }, body: null })

    const raw = makeRaw()
    const log = makeLog()
    await writeAsSSE(raw as any, {}, oauthModel, log, 'trace-4b', 'proj-1')

    expect(raw.chunks.at(-1)).toBe('data: [DONE]\n\n')
    expect(log.error).toHaveBeenCalled()
  })

  it('writes [DONE] and logs on fetch throw', async () => {
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    mockFetch.mockRejectedValue(new Error('network error'))

    const raw = makeRaw()
    const log = makeLog()
    await writeAsSSE(raw as any, {}, oauthModel, log, 'trace-5', 'proj-1')

    expect(raw.chunks.at(-1)).toBe('data: [DONE]\n\n')
    expect(log.error).toHaveBeenCalled()
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ routerId: 'proj-1', outcome: 'error' }))
  })

  it('strips non-standard fields (model, thinking) from assistant messages before forwarding', async () => {
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    mockFetch.mockResolvedValue({ ok: true, status: 200, body: makeReadableStream('') })

    const raw = makeRaw()
    const body = {
      messages: [
        { role: 'user', content: 'ciao' },
        { role: 'assistant', content: 'Ciao!', model: 'gpt-5.5', thinking: 'some thought' },
        { role: 'user', content: 'ok' },
      ],
    }
    await writeAsSSE(raw as any, body, oauthModel, makeLog(), 'trace-strip', 'proj-1')

    const upstreamCall = mockFetch.mock.calls.find((c) => (c[0] as string).includes('chatgpt.com'))
    const sentBody = JSON.parse((upstreamCall as [string, RequestInit])[1].body as string)
    const assistantMsg = sentBody.input.find((m: any) => m.role === 'assistant')
    expect(assistantMsg).toBeDefined()
    expect(assistantMsg.content).toBe('Ciao!')
    expect(assistantMsg.model).toBeUndefined()
    expect(assistantMsg.thinking).toBeUndefined()
  })

  it('strips model-name provider prefix when forwarding model id', async () => {
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    mockFetch.mockResolvedValue({ ok: true, status: 200, body: makeReadableStream('') })

    const raw = makeRaw()
    const prefixedModel = { ...oauthModel, id: 'openai-oauth/gpt-4o' }
    await writeAsSSE(raw as any, {}, prefixedModel, makeLog(), 'trace-6', 'proj-1')

    const upstreamCall = mockFetch.mock.calls.find((c) => (c[0] as string).includes('chatgpt.com'))
    const sentBody = JSON.parse((upstreamCall as [string, RequestInit])[1].body as string)
    expect(sentBody.model).toBe('gpt-4o')
  })

  it('writes [DONE] and logs error when auth file cannot be read', async () => {
    vi.mocked(fs.readFile).mockRejectedValue(new Error('ENOENT'))

    const raw = makeRaw()
    const log = makeLog()
    await writeAsSSE(raw as any, {}, oauthModel, log, 'trace-7', 'proj-1')

    expect(raw.chunks.at(-1)).toBe('data: [DONE]\n\n')
    expect(log.error).toHaveBeenCalled()
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ routerId: 'proj-1', outcome: 'error' }))
  })

  it('maps a tool round trip onto Responses items (chat shapes are refused upstream)', async () => {
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    mockFetch.mockResolvedValue({ ok: true, status: 200, body: makeReadableStream('') })

    const raw = makeRaw()
    const body = {
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'read it' }] },
        { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'Read', arguments: '{"path":"./data.txt"}' } }] },
        { role: 'tool', tool_call_id: 'call_1', content: '42' },
      ],
    }
    await writeAsSSE(raw as any, body, oauthModel, makeLog(), 'trace-8', 'proj-1')

    const upstreamCall = mockFetch.mock.calls.find((c) => (c[0] as string).includes('chatgpt.com'))
    const sentBody = JSON.parse((upstreamCall as [string, RequestInit])[1].body as string)
    expect(sentBody.input).toEqual([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'read it' }] },
      { type: 'function_call', call_id: 'call_1', name: 'Read', arguments: '{"path":"./data.txt"}' },
      { type: 'function_call_output', call_id: 'call_1', output: '42' },
    ])
  })

  it('renders assistant text parts as output_text (input_text is refused for that role)', async () => {
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    mockFetch.mockResolvedValue({ ok: true, status: 200, body: makeReadableStream('') })

    const raw = makeRaw()
    const body = { messages: [{ role: 'assistant', content: [{ type: 'text', text: 'hello' }] }] }
    await writeAsSSE(raw as any, body, oauthModel, makeLog(), 'trace-8b', 'proj-1')

    const upstreamCall = mockFetch.mock.calls.find((c) => (c[0] as string).includes('chatgpt.com'))
    const sentBody = JSON.parse((upstreamCall as [string, RequestInit])[1].body as string)
    expect(sentBody.input[0].content).toEqual([{ type: 'output_text', text: 'hello' }])
  })

  it('writes [DONE] and reports an error when upstream returns no body', async () => {
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    // body: null simulates response with no body
    mockFetch.mockResolvedValue({ ok: true, status: 200, body: null })

    const raw = makeRaw()
    await writeAsSSE(raw as any, {}, oauthModel, makeLog(), 'trace-9', 'proj-1')

    expect(raw.chunks).toContain('data: [DONE]\n\n')
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'error' }))
  })

  it('flushes scrubber remainder when it yields content (lines 252-258)', async () => {
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    // Short content with an email address — scrubber buffer never exceeds N=30 → push() returns ''
    // all content stays in buffer → flush() emits the scrubbed email in a final chunk
    const upstreamSSE = [
      'event: response.output_text.delta',
      'data: {"delta":"send to a@b.com","output_index":0,"content_index":0}',
      '',
    ].join('\n')
    mockFetch.mockResolvedValue({ ok: true, status: 200, body: makeReadableStream(upstreamSSE) })

    const raw = makeRaw()
    // Valid target + valid entities → scrubber is created
    const piiConfig = { policies: [{ name: 'default', target: 'response', entities: ['EMAIL', 'PHONE', 'CREDIT_CARD', 'SSN', 'IBAN'] }] } as any
    await writeAsSSE(raw as any, {}, oauthModel, makeLog(), 'trace-flush', 'proj-1', piiConfig)

    const joined = raw.chunks.join('')
    // flush() emits remaining buffer with [EMAIL] instead of a@b.com
    expect(joined).toContain('[EMAIL]')
    expect(joined).not.toContain('a@b.com')
    expect(joined).toContain('data: [DONE]')
  })

  it('handles empty scrubber flush (line 253 false branch — flushed.length === 0)', async () => {
    // scrubber active but no text deltas → push() never called → buffer stays empty → flush() returns ''
    // → flushed.length === 0 → if-branch false → no flush chunk emitted
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    // Stream with no delta events (only a non-delta event)
    const upstreamSSE = [
      'event: response.done',
      'data: {"type":"response.done"}',
      '',
    ].join('\n')
    mockFetch.mockResolvedValue({ ok: true, status: 200, body: makeReadableStream(upstreamSSE) })

    const raw = makeRaw()
    // Valid target + valid entities → scrubber is created; but no deltas arrive → flush() returns ''
    const piiConfig = { policies: [{ name: 'default', target: 'response', entities: ['EMAIL'] }] } as any
    await writeAsSSE(raw as any, {}, oauthModel, makeLog(), 'trace-flush2', 'proj-1', piiConfig)

    const joined = raw.chunks.join('')
    expect(joined).toContain('data: [DONE]')
    // No flush chunk with content — only the stop chunk and DONE sentinel
    const contentChunks = raw.chunks.filter(c => c.includes('"content"') && !c.includes('"content":{}') && !c.includes('"content":""'))
    expect(contentChunks.length).toBe(0)
  })

  it('handles SSE stream where blocks.pop() returns undefined (line 241 ?? branch)', async () => {
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    // Stream data without any \n\n separator — blocks.pop() returns undefined on split of a string with no \n\n
    // Actually split always returns at least one element, so pop returns that element.
    // The ?? '' fires when blocks array is empty after pop — this happens naturally in the loop.
    // Send data in two chunks: first chunk has no \n\n (no blocks to pop a remainder from an empty rest)
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        // Chunk 1: no \n\n → buffer = full chunk, blocks=[], blocks.pop()=undefined → buffer = ''
        controller.enqueue(encoder.encode('event: ping'))
        // Chunk 2: complete event block
        controller.enqueue(encoder.encode('\n\n'))
        controller.close()
      },
    })
    mockFetch.mockResolvedValue({ ok: true, status: 200, body })

    const raw = makeRaw()
    await writeAsSSE(raw as any, {}, oauthModel, makeLog(), 'trace-blocks', 'proj-1')
    expect(raw.chunks).toContain('data: [DONE]\n\n')
  })

  it('skips whitespace-only blocks in SSE (line 243 false branch — block.trim() === "")', async () => {
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    // Two \n\n in a row creates an empty block between them
    const upstreamSSE = 'event: ping\ndata: {}\n\n\n\nevent: response.output_text.delta\ndata: {"delta":"hi"}\n\n'
    mockFetch.mockResolvedValue({ ok: true, status: 200, body: makeReadableStream(upstreamSSE) })

    const raw = makeRaw()
    await writeAsSSE(raw as any, {}, oauthModel, makeLog(), 'trace-empty-block', 'proj-1')
    expect(raw.chunks).toContain('data: [DONE]\n\n')
  })

  it('creates scrubber from customPatterns when entities array is empty (line 207 outPii.customPatterns?.length branch)', async () => {
    // outPii.entities?.length = 0 (falsy) BUT outPii.customPatterns?.length > 0 (truthy) → scrubber IS created
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    const upstreamSSE = [
      'event: response.output_text.delta',
      'data: {"delta":"my secret tok-abc123 here","output_index":0,"content_index":0}',
      '',
    ].join('\n')
    mockFetch.mockResolvedValue({ ok: true, status: 200, body: makeReadableStream(upstreamSSE) })

    const raw = makeRaw()
    // Policy with empty entities but customPatterns → scrubber uses customPatterns
    const piiConfig = { policies: [{ name: 'default', target: 'response', entities: [], customPatterns: ['tok-[a-z0-9]+'] }] } as any
    await writeAsSSE(raw as any, {}, oauthModel, makeLog(), 'trace-custpat', 'proj-1', piiConfig)

    const joined = raw.chunks.join('')
    // customPattern 'tok-[a-z0-9]+' should be redacted
    expect(joined).toContain('[REDACTED]')
    expect(joined).not.toContain('tok-abc123')
    expect(joined).toContain('data: [DONE]')
  })

  it('flattens chat tools into Responses tools (nested `function` is rejected upstream)', async () => {
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    mockFetch.mockResolvedValue({ ok: true, status: 200, body: makeReadableStream('') })

    const raw = makeRaw()
    const tools = [{ type: 'function', function: { name: 'get_weather', description: 'Get weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }]
    const toolChoice = { type: 'function', function: { name: 'get_weather' } }
    await writeAsSSE(raw as any, { messages: [], tools, tool_choice: toolChoice }, oauthModel, makeLog(), 'trace-tools', 'proj-1')

    const upstreamCall = mockFetch.mock.calls.find((c) => (c[0] as string).includes('chatgpt.com'))
    const sentBody = JSON.parse((upstreamCall as [string, RequestInit])[1].body as string)
    expect(sentBody.tools).toEqual([{
      type: 'function',
      name: 'get_weather',
      description: 'Get weather',
      parameters: { type: 'object', properties: { city: { type: 'string' } } },
      // client schemas are not strict-mode compliant
      strict: false,
    }])
    expect(sentBody.tool_choice).toEqual({ type: 'function', name: 'get_weather' })
  })

  it('removes `pattern` from tool schemas at any depth, keeps an argument named pattern (ROUT-703)', async () => {
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    mockFetch.mockResolvedValue({ ok: true, status: 200, body: makeReadableStream('') })

    const raw = makeRaw()
    const parameters = {
      type: 'object',
      properties: {
        path: { type: 'string', pattern: '^[^\\0]*$' },
        pattern: { type: 'string' },
        files: { type: 'array', items: { type: 'string', pattern: '^[^\\0]*$' } },
        target: { oneOf: [{ type: 'string', pattern: 'x' }, { type: 'null' }] },
      },
    }
    const tools = [{ type: 'function', function: { name: 'Artifact', parameters } }]
    await writeAsSSE(raw as any, { messages: [], tools }, oauthModel, makeLog(), 'trace-pattern', 'proj-1')

    const upstreamCall = mockFetch.mock.calls.find((c) => (c[0] as string).includes('chatgpt.com'))
    const sent = JSON.parse((upstreamCall as [string, RequestInit])[1].body as string).tools[0].parameters
    expect(sent.properties.path).toEqual({ type: 'string' })
    expect(sent.properties.pattern).toEqual({ type: 'string' })
    expect(sent.properties.files.items).toEqual({ type: 'string' })
    expect(sent.properties.target.oneOf[0]).toEqual({ type: 'string' })
    expect(JSON.stringify(parameters)).toContain('"pattern":"^') // input not mutated
  })

  it('streams function calls back as OpenAI tool_call deltas', async () => {
    const upstreamSSE = [
      'event: response.output_item.added',
      'data: {"item":{"id":"fc_1","type":"function_call","call_id":"call_abc","name":"Read","arguments":""},"output_index":0}',
      '',
      'event: response.function_call_arguments.delta',
      'data: {"delta":"{\\"path\\":","item_id":"fc_1"}',
      '',
      'event: response.function_call_arguments.delta',
      'data: {"delta":"\\"./data.txt\\"}","item_id":"fc_1"}',
      '',
      'event: response.completed',
      'data: {"response":{"usage":{"input_tokens":11,"output_tokens":7}}}',
      '',
    ].join('\n')
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    mockFetch.mockResolvedValue({ ok: true, status: 200, body: makeReadableStream(upstreamSSE) })

    const raw = makeRaw()
    await writeAsSSE(raw as any, { messages: [] }, oauthModel, makeLog(), 'trace-fc', 'proj-1')

    const chunks = raw.chunks.filter((c) => c.startsWith('data: {')).map((c) => JSON.parse(c.slice(6)))
    expect(chunks[0].choices[0].delta.tool_calls).toEqual([
      { index: 0, id: 'call_abc', type: 'function', function: { name: 'Read', arguments: '' } },
    ])
    const args = chunks.flatMap((c: any) => c.choices[0].delta.tool_calls ?? []).map((t: any) => t.function?.arguments ?? '').join('')
    expect(args).toBe('{"path":"./data.txt"}')
    const last = chunks.at(-1)
    expect(last.choices[0].finish_reason).toBe('tool_calls')
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ inputTokens: 11, outputTokens: 7, outcome: 'success' }))
  })

  it('falls back to the arguments on output_item.done when no delta carried them', async () => {
    const upstreamSSE = [
      'event: response.output_item.added',
      'data: {"item":{"id":"fc_2","type":"function_call","call_id":"call_z","name":"Bash","arguments":""},"output_index":0}',
      '',
      'event: response.output_item.done',
      'data: {"item":{"id":"fc_2","type":"function_call","call_id":"call_z","name":"Bash","arguments":"{\\"command\\":\\"ls\\"}"}}',
      '',
    ].join('\n')
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    mockFetch.mockResolvedValue({ ok: true, status: 200, body: makeReadableStream(upstreamSSE) })

    const raw = makeRaw()
    await writeAsSSE(raw as any, { messages: [] }, oauthModel, makeLog(), 'trace-fcdone', 'proj-1')

    const joined = raw.chunks.join('')
    expect(joined).toContain('{\\"command\\":\\"ls\\"}')
  })

  it('surfaces a mid-stream response.failed as an error', async () => {
    const upstreamSSE = [
      'event: response.failed',
      'data: {"response":{"error":{"message":"quota exceeded"}}}',
      '',
    ].join('\n')
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    mockFetch.mockResolvedValue({ ok: true, status: 200, body: makeReadableStream(upstreamSSE) })

    const raw = makeRaw()
    const log = makeLog()
    await writeAsSSE(raw as any, { messages: [] }, oauthModel, log, 'trace-failed', 'proj-1')

    expect(log.error).toHaveBeenCalled()
    expect(raw.chunks.at(-1)).toBe('data: [DONE]\n\n')
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'error' }))
  })

  it('uses DEFAULT_AUTH_PATH when authFilePath is absent (line 154 || branch=1)', async () => {
    // apiKey is undefined → DEFAULT_AUTH_PATH ('~/.codex/auth.json') is used
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    mockFetch.mockResolvedValue({ ok: true, status: 200, body: makeReadableStream('') })

    const modelNoKey: ModelConfig = { ...oauthModel, authFilePath: undefined } as unknown as ModelConfig
    const raw = makeRaw()
    await writeAsSSE(raw as any, {}, modelNoKey, makeLog(), 'trace-defkey', 'proj-1')

    // resolveCodexToken called with the expanded DEFAULT_AUTH_PATH
    const calledPath = vi.mocked(fs.readFile).mock.calls[0]![0] as string
    expect(calledPath).not.toContain('~')
    expect(calledPath).toContain('.codex/auth.json')
  })

  it('uses CHATGPT_BASE when model.endpoint is absent (line 167 ?? branch=1)', async () => {
    // endpoint is undefined → ?? CHATGPT_BASE fires
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    mockFetch.mockResolvedValue({ ok: true, status: 200, body: makeReadableStream('') })

    const modelNoEndpoint: ModelConfig = { ...oauthModel, endpoint: undefined as any }
    const raw = makeRaw()
    await writeAsSSE(raw as any, {}, modelNoEndpoint, makeLog(), 'trace-defbase', 'proj-1')

    const upstreamCall = mockFetch.mock.calls.find((c) => (c[0] as string).includes('chatgpt.com'))
    expect(upstreamCall).toBeDefined()
    expect(upstreamCall![0]).toContain('chatgpt.com/backend-api/codex/responses')
  })

  it('non-string or empty delta is ignored (line 212 if branch=0)', async () => {
    // delta is not a string → typeof delta !== 'string' → return early (branch=0 = condition true)
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    // delta field is a number (not string)
    const upstreamSSE = [
      'event: response.output_text.delta',
      'data: {"type":"response.output_text.delta","delta":42,"output_index":0,"content_index":0}',
      '',
      'event: response.output_text.delta',
      'data: {"type":"response.output_text.delta","delta":"","output_index":0,"content_index":0}',
      '',
      'event: response.output_text.delta',
      'data: {"type":"response.output_text.delta","delta":"real","output_index":0,"content_index":0}',
      '',
    ].join('\n')
    mockFetch.mockResolvedValue({ ok: true, status: 200, body: makeReadableStream(upstreamSSE) })

    const raw = makeRaw()
    await writeAsSSE(raw as any, {}, oauthModel, makeLog(), 'trace-nondelta', 'proj-1')

    // Only 'real' chunk should appear (number and empty-string deltas ignored)
    const joined = raw.chunks.join('')
    expect(joined).toContain('"content":"real"')
    expect(joined).not.toContain('"content":42')
  })
})

// ─── jwtExp and refreshTokens edge cases ─────────────────────────────────────

describe('resolveCodexToken — edge cases', () => {
  it('returns exp=0 when jwtExp catch fires (malformed token, line 40)', async () => {
    // Malformed JWT: base64 payload is not valid JSON → JSON.parse throws → catch returns 0
    // exp=0 means token is treated as non-expiring, no refresh triggered
    const malformedToken = 'header.!!!notbase64!!!.sig'
    const authJson = JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { access_token: malformedToken, refresh_token: 'rt', account_id: 'acct' },
      last_refresh: new Date().toISOString(),
    })
    vi.mocked(fs.readFile).mockResolvedValue(authJson as any)

    const result = await resolveCodexToken('/tmp/fake-auth.json', makeLog())
    // Should not throw — returns malformed token as-is since exp=0 means no refresh needed
    expect(result.accessToken).toBe(malformedToken)
    expect(result.accountId).toBe('acct')
  })

  it('treats token without dots as non-expired (line 36 ?? branch=1 — split returns undefined)', async () => {
    // token has no '.' → split('.')[1] = undefined → ?? '' → Buffer.from('') → JSON.parse('') throws → catch → exp=0
    const noDotToken = 'nodottoken'
    const authJson = JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { access_token: noDotToken, refresh_token: 'rt', account_id: 'acct' },
      last_refresh: new Date().toISOString(),
    })
    vi.mocked(fs.readFile).mockResolvedValue(authJson as any)

    const result = await resolveCodexToken('/tmp/fake-auth.json', makeLog())
    // exp=0 → treated as non-expiring → no refresh → returns as-is
    expect(result.accessToken).toBe(noDotToken)
  })

  it('treats token with non-number exp as non-expired (line 38 ternary branch=1)', async () => {
    // JWT payload has exp as a string (not number) → typeof exp === 'number' is false → returns 0
    const nonNumericExpPayload = Buffer.from(JSON.stringify({ exp: 'not-a-number' })).toString('base64url')
    const tokenWithStringExp = `header.${nonNumericExpPayload}.sig`
    const authJson = JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { access_token: tokenWithStringExp, refresh_token: 'rt', account_id: 'acct' },
      last_refresh: new Date().toISOString(),
    })
    vi.mocked(fs.readFile).mockResolvedValue(authJson as any)

    const result = await resolveCodexToken('/tmp/fake-auth.json', makeLog())
    // exp=0 → no refresh → returns original token
    expect(result.accessToken).toBe(tokenWithStringExp)
  })

  it('throws when refresh token HTTP response is not ok (line 56)', async () => {
    // Expired token → triggers refresh → refresh returns non-ok
    vi.mocked(fs.readFile).mockResolvedValue(EXPIRED_AUTH_JSON as any)
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({}),
    }))

    const log = makeLog()
    // refresh fails → catch logs warn → returns expired token (does not throw out)
    const result = await resolveCodexToken('/tmp/fake-auth.json', log)
    expect(log.warn).toHaveBeenCalled()
    expect(result.accessToken).toBe(EXPIRED_TOKEN)
  })

  it('uses existing tokens when OAuth response omits access_token/refresh_token (lines 60-61 ?? branch=1)', async () => {
    // Expired token → refresh → OAuth returns response without access_token or refresh_token
    // → ?? fallback fires, keeping the old tokens
    vi.mocked(fs.readFile).mockResolvedValue(EXPIRED_AUTH_JSON as any)
    vi.mocked(fs.writeFile).mockResolvedValue(undefined)
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ account_id: ACCOUNT_ID }), // no access_token or refresh_token
    }))

    const result = await resolveCodexToken('/tmp/fake-auth.json', makeLog())
    // Falls back to old EXPIRED_TOKEN since refresh response had no access_token
    expect(result.accessToken).toBe(EXPIRED_TOKEN)
  })
})

describe('buildOpenAIOAuthHeaders — array header joining (line 134)', () => {
  it('joins array-valued headers with ", "', () => {
    const h = buildOpenAIOAuthHeaders(ACCESS_TOKEN, ACCOUNT_ID, { 'x-custom': ['a', 'b', 'c'] })
    expect(h['x-custom']).toBe('a, b, c')
  })
})

// ─── .catch(() => {}) function coverage ──────────────────────────────────────

describe('streamOpenAIOAuthChunks — .catch(() => {}) swallows trackUsage rejections', () => {
  it('line 162: swallows trackUsage rejection on auth-file error path', async () => {
    mockTrackUsage.mockRejectedValueOnce(new Error('tracker down'))
    vi.mocked(fs.readFile).mockRejectedValue(new Error('ENOENT'))

    const raw = makeRaw()
    // Should not throw despite trackUsage rejecting
    await writeAsSSE(raw as any, {}, oauthModel, makeLog(), 'trace-c1', 'proj-1')
    expect(raw.chunks.at(-1)).toBe('data: [DONE]\n\n')
    expect(mockTrackUsage).toHaveBeenCalledOnce()
  })

  it('line 177: swallows trackUsage rejection on fetch-throw error path', async () => {
    mockTrackUsage.mockRejectedValueOnce(new Error('tracker down'))
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    mockFetch.mockRejectedValue(new Error('network error'))

    const raw = makeRaw()
    await writeAsSSE(raw as any, {}, oauthModel, makeLog(), 'trace-c2', 'proj-1')
    expect(raw.chunks.at(-1)).toBe('data: [DONE]\n\n')
    expect(mockTrackUsage).toHaveBeenCalledOnce()
  })

  it('line 190: swallows trackUsage rejection on upstream-not-ok path', async () => {
    mockTrackUsage.mockRejectedValueOnce(new Error('tracker down'))
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    mockFetch.mockResolvedValue({ ok: false, status: 403, text: async () => 'Forbidden', body: null })

    const raw = makeRaw()
    await writeAsSSE(raw as any, {}, oauthModel, makeLog(), 'trace-c3', 'proj-1')
    expect(raw.chunks.at(-1)).toBe('data: [DONE]\n\n')
    expect(mockTrackUsage).toHaveBeenCalledOnce()
  })

  it('line 196: swallows trackUsage rejection on null-body success path', async () => {
    mockTrackUsage.mockRejectedValueOnce(new Error('tracker down'))
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    mockFetch.mockResolvedValue({ ok: true, status: 200, body: null })

    const raw = makeRaw()
    await writeAsSSE(raw as any, {}, oauthModel, makeLog(), 'trace-c4', 'proj-1')
    expect(raw.chunks.at(-1)).toBe('data: [DONE]\n\n')
    expect(mockTrackUsage).toHaveBeenCalledOnce()
  })

  it('line 268: swallows trackUsage rejection on success path', async () => {
    mockTrackUsage.mockRejectedValueOnce(new Error('tracker down'))
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    mockFetch.mockResolvedValue({ ok: true, status: 200, body: makeReadableStream('') })

    const raw = makeRaw()
    await writeAsSSE(raw as any, {}, oauthModel, makeLog(), 'trace-c5', 'proj-1')
    expect(raw.chunks.at(-1)).toBe('data: [DONE]\n\n')
    expect(mockTrackUsage).toHaveBeenCalledOnce()
  })
})

describe('resolveCodexToken — id_token in refresh response (line 63 true branch)', () => {
  it('uses id_token from refresh response when present', async () => {
    vi.mocked(fs.readFile).mockResolvedValue(EXPIRED_AUTH_JSON as any)
    vi.mocked(fs.writeFile).mockResolvedValue(undefined)
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ access_token: FRESH_TOKEN, refresh_token: 'new_refresh', id_token: 'new_id_token' }),
    }))

    const result = await resolveCodexToken('/tmp/fake-auth.json', makeLog())
    expect(result.accessToken).toBe(FRESH_TOKEN)
    // The write should include the id_token
    const written = JSON.parse((vi.mocked(fs.writeFile).mock.calls[0]![1] as string))
    expect(written.tokens.id_token).toBe('new_id_token')
  })

  it('expands ~/... path to home directory (line 31 resolvePath branch=0)', async () => {
    // path starts with ~/ → homedir() + path.slice(1) (branch=0 = tilde-expand taken)
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)

    const result = await resolveCodexToken('~/fake-auth.json', makeLog())
    expect(result.accessToken).toBe(ACCESS_TOKEN)
    // Verify readFile was called with expanded path (starts with /)
    const calledPath = vi.mocked(fs.readFile).mock.calls[0]![0] as string
    expect(calledPath).not.toContain('~')
    expect(calledPath).toMatch(/^\//)
  })
})

// ─── resolveOpenAICodexAuth (shared by lane + model Test) ─────────────────────

describe('resolveOpenAICodexAuth', () => {
  it('reads the connection authFilePath, not the default', async () => {
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    const r = await resolveOpenAICodexAuth({ authFilePath: '/custom/auth.json' } as unknown as ModelConfig, makeLog())
    expect(vi.mocked(fs.readFile).mock.calls[0]![0]).toBe('/custom/auth.json')
    expect(r.accessToken).toBe(ACCESS_TOKEN)
  })

  it('falls back to the default auth file when the connection has no credentials', async () => {
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    await resolveOpenAICodexAuth({} as ModelConfig, makeLog())
    expect(vi.mocked(fs.readFile).mock.calls[0]![0] as string).toContain('.codex/auth.json')
  })

  it('treats a non-JWT oauthEnc (path saved by the old form) as an auth file path', async () => {
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    const { encryptCredential, loadCredentialKey } = await import('../../../lib/crypto-cred.js')
    await loadCredentialKey()
    await resolveOpenAICodexAuth({ oauthEnc: encryptCredential('/old/form/auth.json') } as unknown as ModelConfig, makeLog())
    expect(vi.mocked(fs.readFile).mock.calls[0]![0]).toBe('/old/form/auth.json')
  })

  it('uses a stored static JWT as-is', async () => {
    const { encryptCredential, loadCredentialKey } = await import('../../../lib/crypto-cred.js')
    await loadCredentialKey()
    const jwt = 'h.' + Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct_x' } })).toString('base64url') + '.s'
    const r = await resolveOpenAICodexAuth({ oauthEnc: encryptCredential(jwt) } as unknown as ModelConfig, makeLog())
    expect(r).toEqual({ accessToken: jwt, accountId: 'acct_x' })
    expect(fs.readFile).not.toHaveBeenCalled()
  })
})

describe('streamOpenAIOAuthChunks — trace entries', () => {
  it('emits model:request and model:success with tokens so the recap is not incomplete', async () => {
    const sse = [
      'event: response.output_text.delta',
      'data: {"type":"response.output_text.delta","delta":"ok","output_index":0,"content_index":0}',
      '',
      'event: response.completed',
      'data: {"type":"response.completed","response":{"usage":{"input_tokens":20,"output_tokens":9}}}',
      '',
    ].join('\n')
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    mockFetch.mockResolvedValue({ ok: true, status: 200, body: makeReadableStream(sse) })
    const emit = vi.fn()
    for await (const _ of streamOpenAIOAuthChunks({ messages: [] }, oauthModel, makeLog(), { traceId: 't', attribution: { routerId: 'r', token: undefined }, emit })) { /* drain */ }
    const entries = emit.mock.calls.map((c) => c[0])
    expect(entries.map((e) => `${e.panel}:${e.message}`)).toEqual(['request:model:request', 'response:model:success'])
    expect(entries[1].details).toMatchObject({ inputTokens: 20, outputTokens: 9 })
    expect(mockHealth).toHaveBeenCalledWith(oauthModel, true, undefined, 'r', expect.anything())
  })

  it.each([
    ['a subscription model', oauthModel, 'subscription'],
    ['a model with a price', { ...oauthModel, cost: { inputPerMillion: 1, outputPerMillion: 2 } } as ModelConfig, undefined],
  ])('billing on the model:success entry for %s (ROUT-1339)', async (_n, model, billing) => {
    const sse = [
      'event: response.completed',
      'data: {"type":"response.completed","response":{"usage":{"input_tokens":2,"output_tokens":1}}}',
      '',
    ].join('\n')
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    mockFetch.mockResolvedValue({ ok: true, status: 200, body: makeReadableStream(sse) })
    const emit = vi.fn()
    for await (const _ of streamOpenAIOAuthChunks({ messages: [] }, model, makeLog(), { traceId: 't', attribution: { routerId: 'r', token: undefined }, emit })) { /* drain */ }
    expect(emit.mock.calls.map((c) => c[0]).find((e) => e.message === 'model:success').details.billing).toBe(billing)
  })

  it('a truncated answer (response.incomplete) reports stopReason, toolCalls, usage and finish_reason length (ROUT-1102)', async () => {
    const sse = [
      'event: response.output_text.delta',
      'data: {"type":"response.output_text.delta","delta":"ok","output_index":0,"content_index":0}',
      '',
      'event: response.incomplete',
      'data: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"usage":{"input_tokens":20,"output_tokens":9}}}',
      '',
    ].join('\n')
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    mockFetch.mockResolvedValue({ ok: true, status: 200, body: makeReadableStream(sse) })
    const emit = vi.fn()
    const chunks: any[] = []
    for await (const c of streamOpenAIOAuthChunks({ messages: [] }, oauthModel, makeLog(), { traceId: 't', attribution: { routerId: 'r', token: undefined }, emit })) chunks.push(c)
    expect(chunks.at(-1)).toMatchObject({ choices: [{ finish_reason: 'length' }], usage: { prompt_tokens: 20, completion_tokens: 9 } })
    expect(emit.mock.calls.at(-1)![0]).toMatchObject({ message: 'model:success', details: { stopReason: 'max_output_tokens', toolCalls: 0, inputTokens: 20, outputTokens: 9 } })

    // Non-stream answer is built from the same chunks.
    const full = await chunksToChatResponse((async function* () { yield* chunks })(), 'conn/gpt-5')
    expect(full).toMatchObject({ choices: [{ finish_reason: 'length' }], usage: { prompt_tokens: 20, completion_tokens: 9 } })
  })

  it('carries the prompt on model:request (dropped by publishTrace unless traceContent)', async () => {
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    mockFetch.mockResolvedValue({ ok: false, status: 500, text: async () => 'boom' })
    const emit = vi.fn()
    const messages = [{ role: 'user', content: 'hi' }]
    await expect((async () => {
      for await (const _ of streamOpenAIOAuthChunks({ messages }, oauthModel, makeLog(), { traceId: 't', attribution: { routerId: 'r', token: undefined }, emit })) { /* drain */ }
    })()).rejects.toThrow()
    expect(emit.mock.calls[0]![0].content).toEqual({ messages })
  })

  it('emits model:error when the upstream fails', async () => {
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    mockFetch.mockResolvedValue({ ok: false, status: 500, text: async () => 'boom' })
    const emit = vi.fn()
    await expect((async () => {
      for await (const _ of streamOpenAIOAuthChunks({ messages: [] }, oauthModel, makeLog(), { traceId: 't', attribution: { routerId: 'r', token: undefined }, emit })) { /* drain */ }
    })()).rejects.toThrow('HTTP 500')
    expect(emit.mock.calls.at(-1)![0]).toMatchObject({ panel: 'response', message: 'model:error' })
    expect(mockHealth).toHaveBeenCalledWith(oauthModel, false, expect.objectContaining({ category: expect.any(String) }), 'r', expect.anything())
  })
})

describe('buildCodexPayload call settings (ROUT-306)', () => {
  const body = { messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }] }

  it('without settings or with empty settings the payload is identical and has no reasoning or text', () => {
    const plain = buildCodexPayload(body, 'gpt-5')
    expect(buildCodexPayload(body, 'gpt-5', {})).toEqual(plain)
    expect(plain).not.toHaveProperty('reasoning')
    expect(plain).not.toHaveProperty('text')
  })

  it('effort and verbosity use the Responses forms; no token cap is ever written', () => {
    const p = buildCodexPayload(body, 'gpt-5', { effort: 'high', verbosity: 'low', maxOutputTokens: 100 })
    expect(p.reasoning).toEqual({ effort: 'high' })
    expect(p.text).toEqual({ verbosity: 'low' })
    expect(p).not.toHaveProperty('max_output_tokens')
    expect(p).not.toHaveProperty('max_tokens')
  })
})

describe('ROUT-477', () => {
  it('chunksToChatResponse reports the upstream model like the stream, falls back to the given id', async () => {
    const gen = (model?: string) => (async function* () { yield { id: 'c1', ...(model ? { model } : {}), choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }] } as never })()
    expect((await chunksToChatResponse(gen('gpt-5.6-terra'), 'conn/gpt-5.6-terra')).model).toBe('gpt-5.6-terra')
    expect((await chunksToChatResponse(gen(), 'conn/gpt-5.6-terra')).model).toBe('conn/gpt-5.6-terra')
  })
  it('resolveCodexToken: missing auth file gives a neutral error without the path', async () => {
    vi.mocked(fs.readFile).mockRejectedValueOnce(Object.assign(new Error("ENOENT: no such file '/secret/path'"), { code: 'ENOENT' }))
    const err = await resolveCodexToken('/secret/path', { info: vi.fn(), warn: vi.fn() } as never).catch(e => e)
    expect(err.code).toBe('auth_file_unreadable')
    expect(err.message).not.toContain('/secret/path')
  })
})

describe('streamOpenAIOAuthChunks — client disconnect (ROUT-809)', () => {
  it('cancels the upstream and records success + clientAborted when the consumer stops because the client left', async () => {
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(new TextEncoder().encode('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"a","output_index":0,"content_index":0}\n\n')) },
      cancel() { cancelled = true },
    })
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    mockFetch.mockResolvedValue({ ok: true, status: 200, body })
    for await (const _ of streamOpenAIOAuthChunks({ messages: [] }, oauthModel, makeLog(), { traceId: 't', attribution: { routerId: 'r', token: undefined }, clientGone: () => true })) break
    expect(cancelled).toBe(true)
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success', clientAborted: true }))
    expect(mockHealth).toHaveBeenCalledWith(oauthModel, true, undefined, 'r', expect.anything())
  })

  it('an early stop with the client still connected stays an error, without clientAborted', async () => {
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    mockFetch.mockResolvedValue({ ok: true, status: 200, body: makeReadableStream('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"a","output_index":0,"content_index":0}\n\n') })
    for await (const _ of streamOpenAIOAuthChunks({ messages: [] }, oauthModel, makeLog(), { traceId: 't', attribution: { routerId: 'r', token: undefined }, clientGone: () => false })) break
    expect(mockTrackUsage.mock.calls.at(-1)![0]).toMatchObject({ outcome: 'error' })
    expect(mockTrackUsage.mock.calls.at(-1)![0]).not.toHaveProperty('clientAborted')
  })
})

describe('streamOpenAIOAuthChunks — usage attribution (ROUT-948)', () => {
  const owner = { routerId: 'candidate-a', orchestratorId: 'orch', token: { id: 'tok-o', token: 'sk-o', createdAt: '', experiment: { id: 'exp', variantId: 'var' } }, sessionId: 's-1', endUserId: 'u-1', tags: { team: 'x' } }
  const drain = async (attribution: UsageAttribution) => {
    for await (const _ of streamOpenAIOAuthChunks({ messages: [] }, oauthModel, makeLog(), { traceId: 't', attribution })) { /* drain */ }
  }

  beforeEach(() => {
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    mockTrackUsage.mockClear()
  })

  it('writes the record under the attribution it was handed', async () => {
    mockFetch.mockResolvedValue({ ok: true, status: 200, body: makeReadableStream('') })
    await drain(owner)
    expect(mockTrackUsage).toHaveBeenCalledOnce()
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ ...owner, outcome: 'success' }))
  })

  it('writes the failed record under the same attribution', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 500, text: async () => 'boom', body: null })
    await expect(drain(owner)).rejects.toThrow('500')
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ ...owner, outcome: 'error' }))
  })

  it('writes no record for a run that is not traffic', async () => {
    mockFetch.mockResolvedValue({ ok: true, status: 200, body: makeReadableStream('') })
    await drain(UNTRACKED)
    expect(mockTrackUsage).not.toHaveBeenCalled()
  })
})

describe('streamOpenAIOAuthChunks — requests with tools (ROUT-1128)', () => {
  const tools = [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }]
  const drain = async (body: Record<string, unknown>) => {
    for await (const _ of streamOpenAIOAuthChunks(body, oauthModel, makeLog(), { traceId: 't', attribution: { routerId: 'r', token: undefined } })) { /* drain */ }
  }

  beforeEach(() => {
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    mockTrackUsage.mockClear()
  })

  it('marks the upstream 400 on a request with tools', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 400, text: async () => 'tools are not supported', body: null })
    await expect(drain({ messages: [], tools })).rejects.toThrow('400')
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'error', withTools: true, requestRejected: true }))
  })

  it('keeps a 500 as a model fault', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 500, text: async () => 'boom', body: null })
    await expect(drain({ messages: [], tools })).rejects.toThrow('500')
    expect(mockTrackUsage.mock.calls[0]![0]).toMatchObject({ withTools: true })
    expect(mockTrackUsage.mock.calls[0]![0]).not.toHaveProperty('requestRejected')
  })
})
