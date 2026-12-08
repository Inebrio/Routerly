import { describe, it, expect, beforeAll, afterAll } from 'vitest'

// The provider mock's controllable subscription window (ROUT-1091): what the AC1 box run drives.
const mocksPath = new URL('../../../../../tools/provider-mocks/index.mjs', import.meta.url).pathname
let mocks: { url: string; close: () => Promise<void> }

beforeAll(async () => {
  const { startMocks } = await import(mocksPath)
  mocks = await startMocks()
})
afterAll(() => mocks.close())

const post = (body: unknown) => fetch(`${mocks.url}/__mock/unified`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
})
const message = (key = 'mock-unified') => fetch(`${mocks.url}/v1/messages`, {
  method: 'POST', headers: { 'x-api-key': key, 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'claude-x', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }),
})
const H = 'anthropic-ratelimit-unified-'
type State = { pct5h: number; reset5hAt: number; reset7dAt: number; reject: boolean }
const state = async (r: Response) => (await r.json()) as State

describe('provider mock /__mock/unified', () => {
  it('keeps the canned answers until the first POST', async () => {
    expect(await (await fetch(`${mocks.url}/__mock/unified`)).json()).toEqual({})
    const r = await message()
    expect(r.status).toBe(200)
    expect(r.headers.get(`${H}5h-utilization`)).toBe('0.42')
    expect(r.headers.get(`${H}7d-utilization`)).toBe('0.18')
  })

  it('rejects out-of-range or mistyped values with 400 and leaves the state unchanged', async () => {
    for (const bad of [{ pct5h: 1.5 }, { pct5h: '0.5' }, { resetInSec: 0 }, { resetInSec: 1.5 }, { reject: 'yes' }, [1]]) {
      const r = await post(bad)
      expect(r.status, JSON.stringify(bad)).toBe(400)
    }
    expect(await (await fetch(`${mocks.url}/__mock/unified`)).json()).toEqual({})
  })

  it('serves the posted percentage with a reset instant fixed at POST time', async () => {
    const before = Math.floor(Date.now() / 1000)
    const set = await state(await post({ pct5h: 0.55, resetInSec: 240 }))
    expect(set.pct5h).toBe(0.55)
    expect(set.reject).toBe(false)
    expect(set.reset5hAt).toBeGreaterThanOrEqual(before + 240)
    const r1 = await message()
    expect(r1.headers.get(`${H}5h-utilization`)).toBe('0.55')
    expect(r1.headers.get(`${H}5h-reset`)).toBe(String(set.reset5hAt))
    // A later POST that changes only the percentage keeps the same window.
    const set2 = await state(await post({ pct5h: 0.85 }))
    expect(set2.reset5hAt).toBe(set.reset5hAt)
    const r2 = await message()
    expect(r2.headers.get(`${H}5h-utilization`)).toBe('0.85')
    expect(r2.headers.get(`${H}5h-reset`)).toBe(String(set.reset5hAt))
    expect(r2.headers.get(`${H}7d-reset`)).toBe(r1.headers.get(`${H}7d-reset`))
  })

  it('reject answers 429 on the same fixed window, and mock-unified-429 is untouched', async () => {
    const { reset5hAt } = await state(await post({ reject: true }))
    const r = await message()
    expect(r.status).toBe(429)
    expect(r.headers.get(`${H}status`)).toBe('rejected')
    expect(r.headers.get(`${H}representative-claim`)).toBe('five_hour')
    expect(r.headers.get(`${H}5h-status`)).toBe('rejected')
    expect(r.headers.get(`${H}5h-reset`)).toBe(String(reset5hAt))
    const canned = await message('mock-unified-429')
    expect(canned.status).toBe(429)
    expect(Number(canned.headers.get(`${H}5h-reset`))).not.toBe(reset5hAt)
    expect((await post({ reject: false })).status).toBe(200)
    expect((await message()).status).toBe(200)
  })
})
