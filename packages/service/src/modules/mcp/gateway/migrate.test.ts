import { describe, it, expect, vi, beforeEach } from 'vitest'

const db: Record<string, any> = {}
const backups: string[] = []
vi.mock('../../config/loader.js', () => ({
  readConfig: vi.fn(async (k: string) => structuredClone(db[k] ?? [])),
  writeConfig: vi.fn(async (k: string, v: unknown) => { db[k] = structuredClone(v) }),
}))
vi.mock('../../config/backup.js', () => ({ backupConfigFile: vi.fn(async (f: string, l: string) => { backups.push(`${f}:${l}`); return 'x' }) }))

import { migrateMcpGateway } from './migrate.js'

const v1 = (over: object = {}) => ({ id: 'a', label: 'A', url: 'http://10.0.0.5/mcp', enabled: true, tools: { echo: { enabled: true, scope: 'read' } }, allowPrivateNetwork: true, timeoutMs: 1000, maxResponseBytes: 1000, createdAt: 'x', headers: { K: 'enc:v' }, ...over })

beforeEach(() => { for (const k of Object.keys(db)) delete db[k]; backups.length = 0 })

describe('migrateMcpGateway', () => {
  it('drops allowPrivateNetwork, keeps everything else, backs up first', async () => {
    db['mcpServers'] = [v1(), v1({ id: 'b', allowPrivateNetwork: false })]
    await migrateMcpGateway()
    expect(backups).toEqual(['mcpServers:mcp-v2'])
    for (const s of db['mcpServers']) {
      expect(s).not.toHaveProperty('allowPrivateNetwork')
      expect(s).not.toHaveProperty('securityProfileId')
      expect(s.transport).toBe('http')
      expect(s.headers).toEqual({ K: 'enc:v' })
      expect(s.tools.echo).toEqual({ enabled: true, scope: 'read' })
    }
  })

  it('drops the limits and security profiles of the server and of its tools', async () => {
    db['mcpServers'] = [v1({ allowPrivateNetwork: undefined, securityProfileId: 'sec', limits: [{ metric: 'calls', windowType: 'period', period: 'daily', value: 3 }], tools: { echo: { enabled: true, scope: 'write', securityProfileId: 'sec' } } })]
    await migrateMcpGateway()
    const s = db['mcpServers'][0]
    expect(s).not.toHaveProperty('securityProfileId')
    expect(s).not.toHaveProperty('limits')
    expect(s.tools.echo).toEqual({ enabled: true, scope: 'write' })
  })

  it('is idempotent: a second run changes nothing and makes no backup', async () => {
    db['mcpServers'] = [v1()]
    await migrateMcpGateway()
    const after = structuredClone(db['mcpServers'])
    backups.length = 0
    await migrateMcpGateway()
    expect(db['mcpServers']).toEqual(after)
    expect(backups).toEqual([])
  })

  it('creates no gateway: none is open by default and nothing starts working on its own', async () => {
    db['mcpServers'] = [v1()]
    await migrateMcpGateway()
    expect(db['mcpGateways'] ?? []).toEqual([])
  })

  it('gateways: servers = registered keys of exposes (empty list kept), orphans dropped, backup once, idempotent (ROUT-1354)', async () => {
    db['mcpServers'] = [{ ...v1(), id: 'a', transport: 'http' }, { ...v1(), id: 'b', transport: 'http' }, { ...v1(), id: 'c', transport: 'http' }]
    db['mcpGateways'] = [{ id: 'g', exposes: { a: ['echo'], b: [], ghost: ['x'] }, secrets: [] }, { id: 'h', exposes: {}, secrets: [] }]
    await migrateMcpGateway()
    expect(db['mcpGateways']).toEqual([{ id: 'g', servers: ['a', 'b'], exposes: { a: ['echo'], b: [] }, secrets: [] }, { id: 'h', servers: [], exposes: {}, secrets: [] }])
    expect(backups.filter((b) => b.startsWith('mcpGateways'))).toEqual(['mcpGateways:members'])
    await migrateMcpGateway()
    expect(backups.filter((b) => b.startsWith('mcpGateways'))).toEqual(['mcpGateways:members'])
  })

  it('leaves a server that points to a link-local address configured and enabled (every address is allowed)', async () => {
    db['mcpServers'] = [v1({ url: 'http://169.254.169.254/mcp' })]
    await migrateMcpGateway()
    expect(db['mcpServers'][0].url).toBe('http://169.254.169.254/mcp')
    expect(db['mcpServers'][0].enabled).toBe(true)
  })

  it("states transport 'http' on servers written before stdio, once, with a backup", async () => {
    const { allowPrivateNetwork: _drop, ...v2 } = v1({ securityProfileId: null })
    db['mcpServers'] = [v2, { ...v2, id: 'local', transport: 'stdio', stdio: { command: 'node', args: [] } }]
    await migrateMcpGateway()
    expect(db['mcpServers'].map((s: { transport: string }) => s.transport)).toEqual(['http', 'stdio'])
    expect(backups).toEqual(['mcpServers:mcp-v2'])
    backups.length = 0
    await migrateMcpGateway()
    expect(backups).toEqual([])
  })
})
