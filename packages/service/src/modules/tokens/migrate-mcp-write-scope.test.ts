import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn(), writeConfig: vi.fn(), updateConfig: vi.fn() }))
vi.mock('../config/backup.js', () => ({ backupConfigFile: vi.fn() }))

import { readConfig, writeConfig } from '../config/loader.js'
import { backupConfigFile } from '../config/backup.js'
import { migrateMcpWriteScope } from './migrate-mcp-write-scope.js'

const token = (id: string, over: object = {}) => ({ id, name: id, audience: 'mcp', ...over })
const store = (users: unknown[]) =>
  vi.mocked(readConfig).mockImplementation((async (key: string) => (key === 'users' ? users : [])) as never)

beforeEach(() => vi.clearAllMocks())

describe('migrateMcpWriteScope', () => {
  it('keeps create_router_token only on unscoped MCP tokens of owners holding token:write', async () => {
    store([
      { id: 'a', roleId: 'admin', accessTokens: [token('plain'), token('scoped', { permissions: ['router:read'] }), token('api', { audience: 'api' })] },
      { id: 'v', roleId: 'viewer', accessTokens: [token('viewer')] },
      { id: 'n', roleId: 'admin' },
    ])
    expect(await migrateMcpWriteScope()).toBe(1)
    expect(backupConfigFile).toHaveBeenCalledWith('users', 'mcp-write-scope')
    const written = vi.mocked(writeConfig).mock.calls[0]![1] as any[]
    expect(written[0].accessTokens.map((t: any) => t.legacyWriteTools)).toEqual([['create_router_token'], undefined, undefined])
    expect(written[1].accessTokens[0].legacyWriteTools).toBeUndefined()
    expect(written[2]).not.toHaveProperty('accessTokens')
  })

  it('writes and backs up nothing when no token qualifies', async () => {
    store([])
    expect(await migrateMcpWriteScope()).toBe(0)
    expect(writeConfig).not.toHaveBeenCalled()
    expect(backupConfigFile).not.toHaveBeenCalled()
  })
})
