/**
 * ROUT-877: real login (Keycloak form, signature, JWKS) of every sign-in service against a local Keycloak 26 with
 * the realm `test/sso/realm-routerly.json`. Skipped without SSO_KEYCLOAK_URL. Run:
 *
 *   docker run -d --rm --name kc-sso -p 127.0.0.1:8089:8080 -v $PWD/test/sso:/opt/keycloak/data/import:ro \
 *     -e KC_BOOTSTRAP_ADMIN_USERNAME=admin -e KC_BOOTSTRAP_ADMIN_PASSWORD=admin quay.io/keycloak/keycloak:26.0 start-dev --import-realm
 *   SSO_KEYCLOAK_URL=http://127.0.0.1:8089 npx vitest run sso.keycloak   (in packages/service)
 *
 * The issuer (or the OAuth endpoints) of each service is replaced with the realm's, in the test only. Keycloak has
 * no GitHub REST API: for `github` the authorization and token come from Keycloak and `/user*` from a fake.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import Fastify from 'fastify'

const store: Record<string, any> = {}
vi.mock('../config/loader.js', () => ({
  readConfig: vi.fn(async (k: string) => structuredClone(store[k] ?? (k === 'settings' ? {} : []))),
  writeConfig: vi.fn(async (k: string, v: unknown) => { store[k] = structuredClone(v) }),
  updateConfig: vi.fn(async (k: string, fn: (c: any) => any) => { const cur = structuredClone(store[k] ?? (k === 'settings' ? {} : [])); const next = await fn(cur); store[k] = next; return next }),
}))
vi.mock('../auth/jwt.js', () => ({ createSessionToken: vi.fn((id: string) => `jwt-${id}`), verifyToken: vi.fn(() => null), generateRawToken: vi.fn(() => 'raw') }))
vi.mock('../../lib/crypto-cred.js', () => ({ encryptCredential: (v: string) => `enc:${v}`, decryptCredential: (v: string) => v.replace(/^enc:/, ''), loadCredentialKey: async () => {} }))
vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn(async () => {}) }))

import { ssoRoutes, resetRateLimit } from './routes.js'
import { SSO_SERVICES } from './services/index.js'
import { isPasswordService, type OidcService, type OAuthService } from './services/base.js'
import { startFakeIdp } from '../../test-support/sso-idp.js'

const KC = process.env['SSO_KEYCLOAK_URL']?.replace(/\/+$/, '')
const REALM = `${KC}/realms/routerly-sso`
const OIDC = `${REALM}/protocol/openid-connect`

const params: Record<string, Record<string, string>> = {
  google: { allowedDomains: 'corp.test' },
  microsoft: { tenantId: '11111111-2222-3333-4444-555555555555' },
  'azure-b2c': { tenant: 't', policy: 'p' },
  cognito: { region: 'eu-west-1', userPoolId: 'eu-west-1_Abc' },
  okta: { domain: 'dev.okta.com', authServer: 'default' },
  keycloak: { serverUrl: KC ?? '', realm: 'routerly-sso' },
  oidc: { issuer: REALM },
  oauth2: { authorizationUrl: `${OIDC}/auth`, tokenUrl: `${OIDC}/token`, userinfoUrl: `${OIDC}/userinfo`, idField: 'sub', emailField: 'email', groupsField: 'groups' },
  github: {},
}
const rule: Record<string, string> = { google: 'corp.test', github: 'acme/core' }

describe.skipIf(!KC)('login with a real Keycloak', () => {
  let fake: Awaited<ReturnType<typeof startFakeIdp>>
  beforeAll(async () => {
    fake = await startFakeIdp()
    vi.stubGlobal('fetch', fake.fetch)
    for (const [path, body] of Object.entries({ user: { id: 9001 }, 'user/emails': [{ email: 'ann@corp.test', primary: true, verified: true }], 'user/orgs': [{ login: 'acme' }], 'user/teams': [{ slug: 'core', organization: { login: 'acme' } }] })) {
      fake.routes.set(`api.github.com/${path}`, () => ({ body }))
    }
    for (const type of ['google', 'microsoft', 'azure-b2c', 'cognito', 'okta']) vi.spyOn(SSO_SERVICES[type as 'google'] as OidcService, 'issuer').mockReturnValue(REALM)
    vi.spyOn(SSO_SERVICES.github as OAuthService, 'endpoints').mockReturnValue({ authorizationUrl: `${OIDC}/auth`, tokenUrl: `${OIDC}/token`, userinfoUrl: 'https://api.github.com/user' })
  })
  afterAll(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); fake.close() })

  /** The browser: Keycloak login page, form post, redirect back with the code. */
  async function signIn(authorizeUrl: string): Promise<URL> {
    const page = await fetch(authorizeUrl, { redirect: 'manual' })
    const cookie = page.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
    const action = /<form[^>]*id="kc-form-login"[^>]*action="([^"]+)"/.exec(await page.text())?.[1]?.replace(/&amp;/g, '&')
    expect(action, 'Keycloak login form').toBeTruthy()
    const res = await fetch(action!, { method: 'POST', redirect: 'manual', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ username: 'ann', password: 'test-only-password' }) })
    return new URL(res.headers.get('location')!)
  }

  it.each(Object.keys(SSO_SERVICES).filter((t) => !isPasswordService(SSO_SERVICES[t as 'oidc'])))('%s', async (type) => {
    resetRateLimit()
    store['users'] = []
    store['routers'] = []
    store['settings'] = { publicUrl: 'http://rtr.test' }
    // GitHub's default scopes do not exist in Keycloak.
    store['ssoProviders'] = [{ id: type, label: type, type, enabled: true, params: params[type], clientId: 'routerly', clientSecret: 'enc:test-only-client-secret', mappings: [{ group: rule[type] ?? 'eng', roleId: 'viewer', routerIds: [] }], ...(type === 'github' ? { scopes: 'openid' } : {}), ...(type === 'azure-b2c' ? { groupsClaim: 'extension_groups' } : {}), ...(type === 'okta' ? { scopes: 'openid email profile' } : {}) }]
    const a = Fastify({ logger: false })
    await a.register(ssoRoutes)
    const start = await a.inject({ method: 'GET', url: `/api/auth/sso/start?return=/dashboard/login&provider=${type}` })
    expect(start.statusCode).toBe(302)
    const cb = await signIn(start.headers.location as string)
    const res = await a.inject({ method: 'GET', url: `${cb.pathname}${cb.search}` })
    const back = new URL(res.headers.location as string, 'http://x')
    expect(back.searchParams.get('sso_message')).toBeNull()
    expect(back.searchParams.get('sso_ticket')).toBeTruthy()
    expect(store['users']).toMatchObject([{ ssoProviderId: type, email: 'ann@corp.test', roleId: 'viewer' }])
  })
})
