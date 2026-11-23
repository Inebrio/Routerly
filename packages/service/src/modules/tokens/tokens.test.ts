import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { RouterConfig, UserConfig } from '@routerly/shared'

vi.mock('../config/loader.js', () => ({
  readConfig: vi.fn(),
  writeConfig: vi.fn(),
  updateConfig: vi.fn(),
}))
vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }))

import { readConfig, updateConfig } from '../config/loader.js'
import { logAudit } from '../audit/logger.js'
import {
  accessibleRouters,
  routerScope,
  audienceOf,
  authenticateToken,
  hashToken,
  mintToken,
  recordTokenUse,
  rolePermissions,
  warnExpiringTokens,
} from './tokens.js'
import { buildAuthContext } from '../mcp/auth-context.js'

const mockReadConfig = vi.mocked(readConfig)
const mockUpdateConfig = vi.mocked(updateConfig)

const RAW = 'sk-rt-mcp-known-token'
const RAW_API = 'sk-rt-api-known-token'
const future = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString()

function user(overrides: Partial<UserConfig> = {}): UserConfig {
  return {
    id: 'u1',
    email: 'u@example.com',
    passwordHash: 'x',
    roleId: 'viewer',
    routerIds: [],
    accessTokens: [
      {
        id: 'tok-1',
        name: 'laptop',
        audience: 'mcp',
        tokenHash: hashToken(RAW),
        tokenSnippet: RAW.substring(0, 14),
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'tok-api',
        name: 'ci',
        audience: 'api',
        tokenHash: hashToken(RAW_API),
        tokenSnippet: RAW_API.substring(0, 14),
        createdAt: '2026-01-01T00:00:00.000Z',
        expiresAt: future(30),
        permissions: ['model:read', 'user:write'],
      },
    ],
    ...overrides,
  } as UserConfig
}

const ROUTERS = [
  { id: 'proj-1', name: 'Alpha', models: [] },
  { id: 'proj-2', name: 'Beta', models: [], members: [{ userId: 'u-member', role: 'member' }] },
] as unknown as RouterConfig[]

function mockConfig(users: UserConfig[], routers: RouterConfig[] = ROUTERS) {
  mockReadConfig.mockImplementation(async (key: string) => {
    if (key === 'users') return users as never
    if (key === 'routers') return routers as never
    return [] as never
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  mockUpdateConfig.mockImplementation(async (_k, mutate) => mutate(await mockReadConfig('users')) as never)
})

describe('mintToken', () => {
  it('returns a prefixed raw token whose hash, not value, is stored', () => {
    const { raw, token } = mintToken({ name: 'laptop', audience: 'mcp' })
    expect(raw).toMatch(/^sk-rt-mcp-[0-9a-f]{64}$/)
    expect(token.tokenHash).toBe(hashToken(raw))
    expect(token.tokenSnippet).toBe(raw.substring(0, 14))
    expect(JSON.stringify(token)).not.toContain(raw)
    expect(token.expiresAt).toBeUndefined()
    expect(token.permissions).toBeUndefined()
  })

  it('uses the api prefix, expiry and scope for an api token; distinct value every time', () => {
    const { raw, token } = mintToken({ name: 'ci', audience: 'api', expiresAt: future(5), permissions: ['model:read'] })
    expect(raw.startsWith('sk-rt-api-')).toBe(true)
    expect(token.permissions).toEqual(['model:read'])
    expect(mintToken({ name: 'a', audience: 'mcp' }).raw).not.toBe(mintToken({ name: 'a', audience: 'mcp' }).raw)
  })
})

describe('audienceOf', () => {
  it('reads the audience from the prefix; router tokens and JWTs have none', () => {
    expect(audienceOf(RAW)).toBe('mcp')
    expect(audienceOf(RAW_API)).toBe('api')
    expect(audienceOf('sk-rt-router-token')).toBeUndefined()
    expect(audienceOf('eyJ.abc')).toBeUndefined()
  })
})

describe('authenticateToken', () => {
  it('finds the owner by hash; an mcp token has the owner\'s whole role', async () => {
    mockConfig([user()])
    const auth = await authenticateToken(RAW, 'mcp')
    expect(auth.ok && auth.user.id).toBe('u1')
    expect(auth.ok && auth.permissions).toContain('router:read')
  })

  it('an api token is scope ∩ the owner\'s current role', async () => {
    mockConfig([user()]) // viewer: has model:read, not user:write
    const auth = await authenticateToken(RAW_API, 'api')
    expect(auth.ok && auth.permissions).toEqual(['model:read'])
  })

  it('rejects unknown, expired and wrong-audience values', async () => {
    mockConfig([user()])
    expect(await authenticateToken('sk-rt-mcp-other', 'mcp')).toEqual({ ok: false, reason: 'invalid' })
    expect(await authenticateToken(RAW, 'api')).toEqual({ ok: false, reason: 'invalid' })
    expect(await authenticateToken(RAW_API, 'mcp')).toEqual({ ok: false, reason: 'invalid' })
    const expired = user()
    expired.accessTokens![1]!.expiresAt = '2000-01-01T00:00:00.000Z'
    mockConfig([expired])
    expect(await authenticateToken(RAW_API, 'api')).toEqual({ ok: false, reason: 'expired' })
  })

  it('a suspended SSO account\'s personal tokens are refused (ROUT-626), MCP and API alike', async () => {
    mockConfig([{ ...user(), suspendedAt: '2026-11-22T10:00:00.000Z' }])
    expect(await authenticateToken(RAW, 'mcp')).toEqual({ ok: false, reason: 'suspended' })
    expect(await authenticateToken(RAW_API, 'api')).toEqual({ ok: false, reason: 'suspended' })
  })

  it('never reads the users config for a value without a token prefix', async () => {
    mockConfig([user()])
    expect(await authenticateToken('sk-rt-router-token', 'mcp')).toEqual({ ok: false, reason: 'invalid' })
    expect(mockReadConfig).not.toHaveBeenCalled()
  })
})

describe('recordTokenUse', () => {
  it('audits with the token name (never the value) and stamps lastUsedAt through updateConfig', async () => {
    const u = user()
    mockConfig([u])
    await recordTokenUse('GET /api/models', u, u.accessTokens![1]!)
    expect(vi.mocked(logAudit)).toHaveBeenCalledWith(expect.objectContaining({
      action: 'access_token:use', endpoint: 'GET /api/models',
      details: { tokenId: 'tok-api', tokenName: 'ci', audience: 'api' },
    }))
    expect(JSON.stringify(vi.mocked(logAudit).mock.calls)).not.toContain(RAW_API)
    expect(u.accessTokens![1]!.lastUsedAt).toBeTypeOf('string')
  })
})

describe('warnExpiringTokens', () => {
  it('warns only for tokens expiring within 7 days; a token without expiry never warns', async () => {
    const u = user()
    u.accessTokens![1]!.expiresAt = future(3)
    mockConfig([u])
    const warn = vi.fn()
    expect(await warnExpiringTokens({ warn })).toBe(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"ci"'))
  })
})

describe('rolePermissions', () => {
  it('resolves a built-in role', async () => {
    mockConfig([user()])
    expect(await rolePermissions(user())).toContain('router:read')
  })

  it('resolves a custom role from the roles config', async () => {
    mockReadConfig.mockImplementation(async (key: string) =>
      (key === 'roles' ? [{ id: 'custom', name: 'Custom', permissions: ['audit:read'] }] : []) as never,
    )
    expect(await rolePermissions(user({ roleId: 'custom' }))).toEqual(['audit:read'])
  })

  it('returns no permission for an unknown role', async () => {
    mockConfig([user()])
    expect(await rolePermissions(user({ roleId: 'ghost' }))).toEqual([])
  })
})

describe('accessibleRouters', () => {
  it('returns the routers listed in routerIds', async () => {
    mockConfig([user()])

    const routers = await accessibleRouters(user({ routerIds: ['proj-1'] }))

    expect(routers.map(p => p.id)).toEqual(['proj-1'])
  })

  it('includes routers the user is a member of', async () => {
    mockConfig([user()])

    const routers = await accessibleRouters(user({ id: 'u-member', routerIds: [] }))

    expect(routers.map(p => p.id)).toEqual(['proj-2'])
  })

  it('falls back to every router for an unscoped user, as the dashboard does', async () => {
    mockConfig([user()])

    const routers = await accessibleRouters(user({ id: 'u9', routerIds: [] }))

    expect(routers.map(p => p.id)).toEqual(['proj-1', 'proj-2'])
  })
})

describe('buildAuthContext', () => {
  it('builds the context a tool runs with and records the use', async () => {
    mockConfig([user({ routerIds: ['proj-1'] })])

    const resolved = await buildAuthContext(RAW)

    expect('error' in resolved).toBe(false)
    if ('error' in resolved) return
    expect(resolved.context.user).toEqual({ id: 'u1', email: 'u@example.com', roleId: 'viewer' })
    expect(resolved.context.permissions).toContain('router:read')
    expect(resolved.context.routers.map(p => p.id)).toEqual(['proj-1'])
    expect(resolved.context.token.id).toBe('tok-1')
    // The hash never leaves the service through the context's own consumers, but
    // it is the token record itself; what matters is the raw value is not in it.
    expect(JSON.stringify(resolved.context)).not.toContain(RAW)
  })

  it('rejects an unknown token', async () => {
    mockConfig([user()])
    expect(await buildAuthContext('sk-rt-mcp-nope')).toEqual({ error: 'Invalid MCP token.' })
  })

  it('rejects an expired token', async () => {
    const expired = user()
    expired.accessTokens![0]!.expiresAt = '2000-01-01T00:00:00.000Z'
    mockConfig([expired])

    expect(await buildAuthContext(RAW)).toEqual({ error: 'MCP token expired.' })
  })

  it('survives a failing lastUsedAt write', async () => {
    mockConfig([user()])
    mockUpdateConfig.mockRejectedValue(new Error('disk full') as never)

    const resolved = await buildAuthContext(RAW)

    expect('context' in resolved).toBe(true)
  })
})

describe('routerScope (ROUT-781)', () => {
  const R = (id: string, members: any[] = []) => ({ id, members }) as any
  it('null for a user with no routerIds and only a creator membership', () => {
    expect(routerScope({ id: 'u', routerIds: [] }, [R('a', [{ userId: 'u', role: 'admin', origin: 'creator' }]), R('b')])).toBeNull()
  })
  it('limited by an assigned (or legacy) membership, including creator routers', () => {
    const rs = [R('a', [{ userId: 'u', role: 'viewer', origin: 'assigned' }]), R('b', [{ userId: 'u', role: 'admin', origin: 'creator' }]), R('c')]
    expect([...routerScope({ id: 'u', routerIds: [] }, rs)!].sort()).toEqual(['a', 'b'])
    expect([...routerScope({ id: 'u', routerIds: [] }, [R('a', [{ userId: 'u', role: 'viewer' }]), R('c')])!]).toEqual(['a'])
  })
  it('limited by routerIds plus memberships', () => {
    expect([...routerScope({ id: 'u', routerIds: ['c'] }, [R('a', [{ userId: 'u', role: 'admin', origin: 'creator' }]), R('c')])!].sort()).toEqual(['a', 'c'])
  })
})
