/**
 * ROUT-825: real sign-in against OpenLDAP (plain, STARTTLS, ldaps, memberOf and group search). Skipped without
 * SSO_LDAP_HOST. The server certificate must be valid for that host. Run:
 *
 *   docker run -d --rm --name ldap-sso -p 127.0.0.1:3891:389 -p 127.0.0.1:6361:636 -e LDAP_ADMIN_PASSWORD=<pw> \
 *     -e LDAP_TLS_VERIFY_CLIENT=never -e LDAP_TLS_CRT_FILENAME=ldap.crt -e LDAP_TLS_KEY_FILENAME=ldap.key \
 *     -e LDAP_TLS_CA_CRT_FILENAME=ca.crt -v <certs>:/container/service/slapd/assets/certs osixia/openldap:1.5.0 --copy-service
 *   SSO_LDAP_HOST=localhost SSO_LDAP_PORT=3891 SSO_LDAPS_PORT=6361 SSO_LDAP_CA=<certs>/ca.crt \
 *     SSO_LDAP_ADMIN_PASSWORD=<pw> npx vitest run sso.ldap   (in packages/service)
 */
import { describe, it, expect, vi, beforeAll } from 'vitest'
import Fastify from 'fastify'
import { readFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'

const store: Record<string, any> = {}
vi.mock('../config/loader.js', () => ({
  readConfig: vi.fn(async (k: string) => structuredClone(store[k] ?? (k === 'settings' ? {} : []))),
  writeConfig: vi.fn(async (k: string, v: unknown) => { store[k] = structuredClone(v) }),
  updateConfig: vi.fn(async (k: string, fn: (c: any) => any) => { const cur = structuredClone(store[k] ?? (k === 'settings' ? {} : [])); const next = await fn(cur); store[k] = next; return next }),
}))
vi.mock('../auth/jwt.js', () => ({ createSessionToken: vi.fn((id: string) => `jwt-${id}`), verifyToken: vi.fn(() => null), generateRawToken: vi.fn(() => 'raw') }))
vi.mock('../../lib/crypto-cred.js', () => ({ encryptCredential: (v: string) => `enc:${v}`, decryptCredential: (v: string) => v.replace(/^enc:/, ''), loadCredentialKey: async () => {} }))
vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn(async () => {}) }))

import { Client } from 'ldapts'
import { normalizeSsoParams } from '@routerly/shared'
import { ssoRoutes, resetRateLimit } from './routes.js'

const HOST = process.env['SSO_LDAP_HOST']
const PLAIN = `ldap://${HOST}:${process.env['SSO_LDAP_PORT'] ?? 389}`
const SECURE = `ldaps://${HOST}:${process.env['SSO_LDAPS_PORT'] ?? 636}`
const BASE = 'dc=example,dc=org'
const ADMIN = `cn=admin,${BASE}`
const ADMIN_PW = process.env['SSO_LDAP_ADMIN_PASSWORD'] ?? ''
const PW = randomBytes(12).toString('hex')
const ca = HOST ? readFileSync(process.env['SSO_LDAP_CA']!, 'utf8') : ''

describe.skipIf(!HOST)('login with a real OpenLDAP', () => {
  beforeAll(async () => {
    const c = new Client({ url: PLAIN })
    await c.bind(ADMIN, ADMIN_PW)
    const add = (dn: string, attrs: Record<string, string | string[]>) => c.add(dn, attrs).catch((e) => { if (e.code !== 68) throw e })
    const del = (dn: string) => c.del(dn).catch(() => {})
    for (const dn of [`cn=eng,ou=groups,${BASE}`, `cn=ops,ou=groups,${BASE}`, `uid=ann,ou=people,${BASE}`, `uid=bob,ou=people,${BASE}`]) await del(dn)
    await add(`ou=people,${BASE}`, { objectClass: 'organizationalUnit', ou: 'people' })
    await add(`ou=groups,${BASE}`, { objectClass: 'organizationalUnit', ou: 'groups' })
    for (const uid of ['ann', 'bob']) await add(`uid=${uid},ou=people,${BASE}`, { objectClass: 'inetOrgPerson', uid, cn: uid, sn: uid, mail: `${uid}@corp.test`, userPassword: PW })
    for (const cn of ['eng', 'ops']) await add(`cn=${cn},ou=groups,${BASE}`, { objectClass: 'groupOfUniqueNames', cn, uniqueMember: `uid=ann,ou=people,${BASE}` })
    await c.unbind()
  })

  const run = async (params: Record<string, string>, username = 'ann', password = PW) => {
    resetRateLimit()
    Object.assign(store, {
      users: [], routers: [], settings: {},
      ssoProviders: [{ id: 'dir', label: 'Directory', type: 'ldap', enabled: true, params: normalizeSsoParams('ldap', { baseDn: BASE, ...params }).params, clientId: ADMIN, clientSecret: `enc:${ADMIN_PW}`, mappings: [{ group: 'eng', roleId: 'viewer', routerIds: [] }] }],
    })
    const a = Fastify({ logger: false })
    await a.register(ssoRoutes)
    const res = await a.inject({ method: 'POST', url: '/api/auth/sso/login', payload: { provider: 'dir', username, password } })
    return { status: res.statusCode, error: res.json().error }
  }

  it.each<[string, () => Record<string, string>]>([
    ['plain, memberOf', () => ({ serverUrl: PLAIN, security: 'none' })],
    ['STARTTLS with a private CA', () => ({ serverUrl: PLAIN, caCertificate: ca })],
    ['ldaps with a private CA, group search', () => ({ serverUrl: SECURE, caCertificate: ca, groupBaseDn: `ou=groups,${BASE}` })],
  ])('%s', async (_name, params) => {
    expect(await run(params())).toEqual({ status: 200 })
    expect(store['users']).toMatchObject([{ email: 'ann@corp.test', roleId: 'viewer', externalId: expect.stringMatching(/^[0-9a-f-]{36}$/) }])
  })

  it.each<[string, () => Record<string, string>]>([
    ['STARTTLS', () => ({ serverUrl: PLAIN })],
    ['ldaps', () => ({ serverUrl: SECURE })],
  ])('refuses an untrusted certificate (%s)', async (_name, params) => {
    expect(await run(params())).toEqual({ status: 502, error: 'sso_unreachable' })
  })

  it('wrong password, unknown user and filter injection read the same', async () => {
    const p = { serverUrl: PLAIN, security: 'none' }
    for (const [user, password] of [['ann', 'wrong'], ['nobody', PW], ['*)(uid=*', PW], ['*', PW]]) expect(await run(p, user, password)).toEqual({ status: 401, error: 'sso_invalid_credentials' })
  })

  it('a user outside the mapped groups is refused', async () => {
    expect(await run({ serverUrl: PLAIN, security: 'none' }, 'bob')).toEqual({ status: 403, error: 'sso_no_group' })
  })

  it('wrong base DN = configuration, nothing listening = unreachable', async () => {
    expect(await run({ serverUrl: PLAIN, security: 'none', baseDn: 'dc=nope' })).toEqual({ status: 502, error: 'sso_failed' })
    expect(await run({ serverUrl: `ldap://${HOST}:1`, security: 'none' })).toEqual({ status: 502, error: 'sso_unreachable' })
  })
})
