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

describe('provider mock subscription usage endpoint (ROUT-1377)', () => {
  const usage = (key = 'mock-ok') => fetch(`${mocks.url}/api/oauth/usage`, { headers: { authorization: `Bearer ${key}` } })
  const set = (body: unknown) => fetch(`${mocks.url}/__mock/usage`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })

  it('answers the two windows, then what was posted', async () => {
    const first = await (await usage()).json() as Record<string, { utilization: number; resets_at: string }>
    expect(first['five_hour']!.utilization).toBe(42)
    expect(first['seven_day']!.utilization).toBe(18)
    expect(Date.parse(first['five_hour']!.resets_at)).toBeGreaterThan(Date.now())
    await set({ fiveHour: 61, sevenDay: 25 })
    expect(await (await usage()).json()).toMatchObject({ five_hour: { utilization: 61 }, seven_day: { utilization: 25 } })
  })

  it('adds the Opus family window once a value is posted (ROUT-1349)', async () => {
    expect(await (await usage()).json()).not.toHaveProperty('seven_day_opus')
    await set({ sevenDayOpus: 91 })
    expect(await (await usage()).json()).toMatchObject({ seven_day_opus: { utilization: 91, resets_at: expect.any(String) } })
  })

  it('answers the posted status and body, until it is reset', async () => {
    await set({ status: 403, body: 'does not meet scope requirement user:profile' })
    const refused = await usage()
    expect(refused.status).toBe(403)
    expect(await refused.text()).toContain('user:profile')
    await set({ status: 200 })
    expect((await usage()).status).toBe(200)
  })

  it('refuses a credential that is not a mock one', async () => {
    expect((await usage('sk-ant-oat-real')).status).toBe(401)
  })
})
