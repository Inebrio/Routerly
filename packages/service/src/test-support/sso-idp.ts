/**
 * Test double of every identity provider (ROUT-877), following the specifications: discovery, JWKS, authorization
 * code with PKCE S256, client authentication, single-use codes, nonce. The real hosts (accounts.google.com,
 * api.github.com...) reach it because the TEST rewrites `fetch`: production code has no override.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { createHash, createSign, generateKeyPairSync, randomBytes } from 'node:crypto'

export interface FakeApp {
  clientId: string
  clientSecret?: string
  /** `basic`: the discovery document does not name a method (OIDC default); `post`: it offers only post; `oauth`: no discovery. */
  auth: 'basic' | 'post' | 'oauth'
  redirectUri: string
  /** OIDC: the issuer URL; `docIssuer` when the discovery document names another one (Azure AD B2C). */
  issuer?: string
  docIssuer?: string
  /** `iss` of the ID token when it differs from the discovery document (Google without scheme). */
  tokenIssuer?: string
  claims?: Record<string, unknown>
  authorizationUrl: string
  tokenUrl: string
}

type Handler = (req: IncomingMessage, body: string) => { status?: number; body: unknown; headers?: Record<string, string> } | 'hang'

export async function startFakeIdp() {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' }
  const apps: FakeApp[] = []
  /** Extra endpoints (userinfo, GitHub API, Graph) by `host/path` (+ `?page=N`). */
  const routes = new Map<string, Handler>()
  const codes = new Map<string, { app: FakeApp; challenge: string; nonce: string | null }>()
  const issued: string[] = []
  const state = { tokenError: false }
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const token = () => { const t = `tok_${randomBytes(12).toString('hex')}`; issued.push(t); return t }
  const idToken = (claims: Record<string, unknown>) => {
    const data = `${b64({ alg: 'RS256', kid: 'k1' })}.${b64(claims)}`
    const jwt = `${data}.${createSign('sha256').update(data).sign(privateKey).toString('base64url')}`
    issued.push(jwt)
    return jwt
  }

  function answer(req: IncomingMessage, body: string): ReturnType<Handler> {
    const u = new URL(`https://${req.url!.slice(1)}`)
    const at = u.origin + u.pathname
    const key = u.host + u.pathname + (u.searchParams.get('page') ? `?page=${u.searchParams.get('page')}` : '')
    const custom = routes.get(key)
    if (custom) return custom(req, body)
    for (const app of apps) {
      if (app.issuer && at === `${app.issuer}/.well-known/openid-configuration`) {
        return { body: { issuer: app.docIssuer ?? app.issuer, authorization_endpoint: app.authorizationUrl, token_endpoint: app.tokenUrl, jwks_uri: `${app.issuer}/jwks`, ...(app.auth === 'post' ? { token_endpoint_auth_methods_supported: ['client_secret_post'] } : {}) } }
      }
      if (app.issuer && at === `${app.issuer}/jwks`) return { body: { keys: [jwk] } }
    }
    const authorize = apps.find((a) => a.authorizationUrl === at && a.clientId === u.searchParams.get('client_id'))
    if (authorize) {
      const q = u.searchParams
      if (q.get('response_type') !== 'code' || q.get('redirect_uri') !== authorize.redirectUri || q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge') || !q.get('state')) return { status: 400, body: { error: 'invalid_request' } }
      const code = `code_${randomBytes(12).toString('hex')}`
      issued.push(code)
      codes.set(code, { app: authorize, challenge: q.get('code_challenge')!, nonce: q.get('nonce') })
      return { status: 302, body: {}, headers: { location: `${authorize.redirectUri}?code=${code}&state=${q.get('state')}` } }
    }
    if (apps.some((a) => a.tokenUrl === at) && req.method === 'POST') {
      const form = new URLSearchParams(body)
      const grant = codes.get(form.get('code') ?? '')
      if (!grant || grant.app.tokenUrl !== at) return { status: 400, body: { error: 'invalid_grant' } }
      const app = grant.app
      const basic = req.headers.authorization?.startsWith('Basic ') ? Buffer.from(req.headers.authorization.slice(6), 'base64').toString().split(':').map((v) => decodeURIComponent(v.replace(/\+/g, ' '))) : undefined
      const sent = app.auth === 'basic' && app.clientSecret ? basic : basic ? undefined : [form.get('client_id'), form.get('client_secret') ?? undefined]
      if (!sent || sent[0] !== app.clientId || sent[1] !== app.clientSecret) return { status: 401, body: { error: 'invalid_client' } }
      // An IdP that repeats what it received: nothing of it may reach a log or an answer.
      if (state.tokenError) return { status: 400, body: { error: 'invalid_grant', error_description: `bad code ${form.get('code')} secret ${app.clientSecret} verifier ${form.get('code_verifier')}` } }
      codes.delete(form.get('code')!)
      if (form.get('redirect_uri') !== app.redirectUri || createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') !== grant.challenge) return { status: 400, body: { error: 'invalid_grant' } }
      if (app.auth === 'oauth') return { body: { access_token: token(), token_type: 'bearer' } }
      const now = Math.floor(Date.now() / 1000)
      return { body: { access_token: token(), token_type: 'Bearer', id_token: idToken({ iss: app.tokenIssuer ?? app.docIssuer ?? app.issuer, aud: app.clientId, iat: now, exp: now + 300, nonce: grant.nonce, ...app.claims }) } }
    }
    return { status: 404, body: { error: 'not_found' } }
  }

  const server: Server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      const r = answer(req, body)
      if (r === 'hang') return
      res.writeHead(r.status ?? 200, { 'content-type': 'application/json', ...r.headers })
      res.end(JSON.stringify(r.body))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as { port: number }).port
  const real = globalThis.fetch
  const rewritten: typeof fetch = (input, init) => {
    const u = new URL(String(input))
    return u.protocol === 'https:' ? real(`http://127.0.0.1:${port}/${u.host}${u.pathname}${u.search}`, init) : real(input, init)
  }
  return {
    apps, routes, issued, state, idToken,
    fetch: rewritten,
    close: () => { server.closeAllConnections(); server.close() },
  }
}
