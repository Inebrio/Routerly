import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import { readFile, rm } from 'node:fs/promises'

vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }))

const fsFault = vi.hoisted(() => ({ failInstancesWrite: false }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      if (fsFault.failInstancesWrite && String(to).endsWith('instances.json')) throw new Error('disk full')
      return actual.rename(from, to)
    },
  }
})

import { initConfigDirs, readConfig, writeConfig } from '../config/loader.js'
import { createSessionToken, loadSecret } from '../auth/jwt.js'
import { loadCredentialKey } from '../../lib/crypto-cred.js'
import { CONFIG_PATHS } from '../../lib/paths.js'
import { catalogFetcher } from '../catalog/fetcher.js'
import type { ProviderCatalog } from '../catalog/fetcher.js'
import { syncModelsFromCatalog } from '../catalog/sync.js'
import '../optimizers/headroom/index.js'
import { apiRoutes } from './api.js'

// Real-filesystem proof (RLY-631): a model and its connection are read, checked and written under both file locks.
let app: FastifyInstance

beforeAll(async () => {
  await initConfigDirs()
  await loadSecret()
  await loadCredentialKey()
})
beforeEach(async () => {
  fsFault.failInstancesWrite = false
  await writeConfig('settings', { port: 3000, host: '0.0.0.0', dashboardEnabled: true, logLevel: 'info' } as never)
  await writeConfig('users', ['adm:admin', 'ope:operator', 'view:viewer'].map((u) => {
    const [id, roleId] = u.split(':')
    return { id, email: `${id}@x.test`, passwordHash: 'x', roleId, routerIds: [] }
  }) as never)
  await writeConfig('routers', [])
  await writeConfig('instances', [])
  await writeConfig('connections', [])
  app = Fastify({ logger: false })
  await app.register(apiRoutes)
  await app.ready()
})
afterEach(async () => {
  vi.restoreAllMocks()
  await app.close()
})

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
const call = (method: Method, url: string, payload?: object, as = 'adm') =>
  app.inject({ method, url, headers: { authorization: `Bearer ${createSessionToken(as, 'x')}` }, ...(payload ? { payload } : {}) })
const model = (id: string, extra: object = {}) =>
  ({ id, provider: 'openai', endpoint: 'http://e.test/v1', apiKey: `sk-${id}`, inputPerMillion: 1, outputPerMillion: 2, contextWindow: 1000, ...extra })
const post = (id: string, extra: object = {}) => call('POST', '/api/models', model(id, extra))
const instances = () => readConfig('instances')
const connections = () => readConfig('connections')
const instance = async (id: string) => (await instances()).find((i) => i.id === id)!
const range = (n: number) => Array.from({ length: n }, (_, i) => `m${i}`)
const statuses = (rs: { statusCode: number }[]) => rs.map((r) => r.statusCode).sort()
const files = () => Promise.all([readFile(CONFIG_PATHS.instances, 'utf-8'), readFile(CONFIG_PATHS.connections, 'utf-8')])
const shared = (id = 'shared') => ({ id, providerId: 'openai', label: id, endpoint: 'http://e.test/v1', credentials: { apiKey: 'sk-shared' }, enabled: true })

async function expectNoOrphans() {
  const used = new Set((await instances()).map((i) => i.connectionId))
  const known = new Set((await connections()).map((c) => c.id))
  expect([...used].filter((id) => !known.has(id))).toEqual([])
  expect([...known].filter((id) => !used.has(id))).toEqual([])
}

const catalog = (input: number): ProviderCatalog =>
  ({ openai: { endpoint: 'http://e.test/v1', models: [{ id: 'gpt-x', input, output: 20, contextWindow: 2000 }] } }) as unknown as ProviderCatalog

function gate() {
  let open!: () => void
  const wait = new Promise<void>((resolve) => { open = resolve })
  return { wait, open }
}

describe('model writes - concurrent requests', () => {
  it.each([8, 16])('%i concurrent creates are all saved, each with its connection', async (n) => {
    const rs = await Promise.all(range(n).map((id) => post(id)))
    expect(rs.map((r) => r.statusCode)).toEqual(Array(n).fill(201))
    expect((await instances()).map((i) => i.id).sort()).toEqual(range(n).sort())
    expect((await connections()).map((c) => c.id).sort()).toEqual(range(n).map((id) => `conn-for-${id}`).sort())
    await expectNoOrphans()
    expect(new Set((await connections()).map((c) => c.label)).size).toBe(n)
  })

  it('8 concurrent creates with one id save one model with the credentials of the winner', async () => {
    const rs = await Promise.all(range(8).map((k) => post('same', { apiKey: `sk-${k}` })))
    expect(statuses(rs)).toEqual([201, ...Array(7).fill(409)])
    const winner = rs.findIndex((r) => r.statusCode === 201)
    expect(await instances()).toHaveLength(1)
    expect(await connections()).toHaveLength(1)
    expect((await connections())[0]!.credentials['apiKey']).toBe(`sk-m${winner}`)
  })

  it('a delete of a connection against a create bound to it never leaves a model without connection', async () => {
    for (let round = 0; round < 20; round++) {
      await writeConfig('instances', [])
      await writeConfig('connections', [shared()])
      const bind = () => post('bound', { connectionId: 'shared', apiKey: undefined })
      const remove = () => call('DELETE', '/api/connections/shared')
      const [a, b] = await Promise.all(round % 2 ? [remove(), bind()] : [bind(), remove()])
      const [del, create] = round % 2 ? [a!, b!] : [b!, a!]
      expect([[409, 201], [204, 404]]).toContainEqual([del.statusCode, create.statusCode])
      expect(await instances()).toHaveLength(create.statusCode === 201 ? 1 : 0)
      expect(await connections()).toHaveLength(create.statusCode === 201 ? 1 : 0)
    }
  })

  it('8 concurrent edits, one renaming, are all saved and routers follow the new id', async () => {
    for (const id of range(8)) await post(id)
    await writeConfig('routers', [{ id: 'r', models: [{ modelId: 'm0' }], tokens: [] }] as never)
    const rs = await Promise.all(range(8).map((id, k) => call('PUT', `/api/models/${id}`, { contextWindow: 5000 + k, ...(k === 0 ? { id: 'renamed' } : {}) })))
    expect(rs.map((r) => r.statusCode)).toEqual(Array(8).fill(200))
    for (let k = 0; k < 8; k++) expect((await instance(k === 0 ? 'renamed' : `m${k}`)).contextWindow).toBe(5000 + k)
    expect((await readConfig('routers'))[0]!.models[0]!.modelId).toBe('renamed')
    expect((await instance('renamed')).connectionId).toBe('conn-for-renamed')
    await expectNoOrphans()
  })

  it('a patch of an instance and a create are both saved', async () => {
    await post('a')
    const rs = await Promise.all([call('PATCH', '/api/instances/a', { contextWindow: 7777 }), post('b')])
    expect(rs.map((r) => r.statusCode)).toEqual([200, 201])
    expect((await instance('a')).contextWindow).toBe(7777)
    expect(await instance('b')).toBeDefined()
  })

  it('a delete of a model and a create are both applied', async () => {
    await post('a')
    const rs = await Promise.all([call('DELETE', '/api/models/a'), post('b')])
    expect(statuses(rs)).toEqual([201, 204])
    expect((await instances()).map((i) => i.id)).toEqual(['b'])
    await expectNoOrphans()
  })

  it('a model added or priced by hand while the catalog sync is downloading is kept', async () => {
    await post('openai/gpt-x', { fieldOverrides: {} })
    const download = gate()
    vi.spyOn(catalogFetcher, 'get').mockImplementation(async () => { await download.wait; return catalog(10) })
    const syncing = syncModelsFromCatalog('0.0.0')
    expect((await call('PUT', '/api/models/openai%2Fgpt-x', { inputPerMillion: 3, outputPerMillion: 4 })).statusCode).toBe(200)
    expect((await post('other')).statusCode).toBe(201)
    download.open()
    await syncing
    expect((await instance('openai/gpt-x')).cost).toMatchObject({ inputPerMillion: 3, outputPerMillion: 4 })
    expect(await instance('other')).toBeDefined()
  })

  it('an import into a connection deleted while the catalog was read answers 404 and adds nothing', async () => {
    await writeConfig('connections', [shared()])
    vi.spyOn(catalogFetcher, 'get').mockImplementation(async () => {
      await writeConfig('connections', [])
      return catalog(10)
    })
    const r = await call('POST', '/api/connections/shared/models/import', { models: ['gpt-x'] })
    expect(r.statusCode).toBe(404)
    expect(await instances()).toEqual([])
  })

  it('a price that is not valid answers 400 and leaves no connection', async () => {
    const bad = await post('a', { outputPerMillion: undefined })
    expect(bad.statusCode).toBe(400)
    expect(await connections()).toEqual([])
    await post('a')
    const before = await files()
    const edit = await call('PUT', '/api/models/a', { apiKey: 'sk-new', priceUntracked: true, inputPerMillion: 1 })
    expect(edit.statusCode).toBe(400)
    expect(await files()).toEqual(before)
  })

  describe('a failed write of instances.json leaves connections.json as it was', () => {
    async function expectUntouched(request: () => ReturnType<typeof call>) {
      const before = await files()
      fsFault.failInstancesWrite = true
      const r = await request()
      expect(r.statusCode).toBeGreaterThanOrEqual(500)
      expect(await files()).toEqual(before)
    }
    it('on create', async () => {
      await post('a')
      await expectUntouched(() => post('b'))
    })
    it('on rename', async () => {
      await post('a')
      await post('z')
      await expectUntouched(() => call('PUT', '/api/models/a', { id: 'b', apiKey: 'sk-new' }))
    })
    it('on the delete of a connection with catalog models', async () => {
      await writeConfig('connections', [shared('first'), shared('second')])
      await writeConfig('instances', [{ id: 'c', connectionId: 'first', upstreamModelId: 'gpt-x', contextWindow: 1, source: 'catalog' }] as never)
      await expectUntouched(() => call('DELETE', '/api/connections/first'))
    })
  })

  it('a user without the permission gets 403 and the files are unchanged', async () => {
    await post('a')
    const before = await files()
    const rs = await Promise.all([
      call('POST', '/api/models', model('b'), 'view'),
      call('PUT', '/api/models/a', { contextWindow: 9 }, 'view'),
      call('DELETE', '/api/connections/conn-for-a', undefined, 'view'),
      call('PATCH', '/api/instances/a', { contextWindow: 9 }, 'view'),
    ])
    expect(rs.map((r) => r.statusCode)).toEqual([403, 403, 403, 403])
    expect(await files()).toEqual(before)
    expect((await call('POST', '/api/models', model('b'), 'ope')).statusCode).toBe(201)
  })

  it('the first create in a home without instances and connections answers within 5 seconds', async () => {
    await rm(CONFIG_PATHS.connections)
    await rm(CONFIG_PATHS.instances)
    expect((await post('first')).statusCode).toBe(201)
    await expectNoOrphans()
  }, 5_000)
})
