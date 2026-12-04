import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import type { ModelConfig } from '@routerly/shared'
import { buildOpenAIOAuthHeaders, streamOpenAIOAuthChunks, resolveCodexToken, chunksToChatResponse, resolveOpenAICodexAuth, buildCodexPayload } from './openaiOAuthForward.js'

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
    expect(err.message).toContain('Ricollega la connessione')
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

// ─── forwardOpenAIOAuthSSE ────────────────────────────────────────────────────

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
    for await (const _ of streamOpenAIOAuthChunks({ messages: [] }, oauthModel, makeLog(), { token: undefined, traceId: 't', routerId: 'r', emit })) { /* drain */ }
    const entries = emit.mock.calls.map((c) => c[0])
    expect(entries.map((e) => `${e.panel}:${e.message}`)).toEqual(['request:model:request', 'response:model:success'])
    expect(entries[1].details).toMatchObject({ inputTokens: 20, outputTokens: 9 })
    expect(mockHealth).toHaveBeenCalledWith(oauthModel, true, undefined, 'r', expect.anything())
  })

  it('carries the prompt on model:request (dropped by publishTrace unless traceContent)', async () => {
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    mockFetch.mockResolvedValue({ ok: false, status: 500, text: async () => 'boom' })
    const emit = vi.fn()
    const messages = [{ role: 'user', content: 'hi' }]
    await expect((async () => {
      for await (const _ of streamOpenAIOAuthChunks({ messages }, oauthModel, makeLog(), { token: undefined, traceId: 't', routerId: 'r', emit })) { /* drain */ }
    })()).rejects.toThrow()
    expect(emit.mock.calls[0]![0].content).toEqual({ messages })
  })

  it('emits model:error when the upstream fails', async () => {
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    mockFetch.mockResolvedValue({ ok: false, status: 500, text: async () => 'boom' })
    const emit = vi.fn()
    await expect((async () => {
      for await (const _ of streamOpenAIOAuthChunks({ messages: [] }, oauthModel, makeLog(), { token: undefined, traceId: 't', routerId: 'r', emit })) { /* drain */ }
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
    for await (const _ of streamOpenAIOAuthChunks({ messages: [] }, oauthModel, makeLog(), { token: undefined, traceId: 't', routerId: 'r', clientGone: () => true })) break
    expect(cancelled).toBe(true)
    expect(mockTrackUsage).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success', clientAborted: true }))
    expect(mockHealth).toHaveBeenCalledWith(oauthModel, true, undefined, 'r', expect.anything())
  })

  it('an early stop with the client still connected stays an error, without clientAborted', async () => {
    vi.mocked(fs.readFile).mockResolvedValue(FAKE_AUTH_JSON as any)
    mockFetch.mockResolvedValue({ ok: true, status: 200, body: makeReadableStream('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"a","output_index":0,"content_index":0}\n\n') })
    for await (const _ of streamOpenAIOAuthChunks({ messages: [] }, oauthModel, makeLog(), { token: undefined, traceId: 't', routerId: 'r', clientGone: () => false })) break
    expect(mockTrackUsage.mock.calls.at(-1)![0]).toMatchObject({ outcome: 'error' })
    expect(mockTrackUsage.mock.calls.at(-1)![0]).not.toHaveProperty('clientAborted')
  })
})
