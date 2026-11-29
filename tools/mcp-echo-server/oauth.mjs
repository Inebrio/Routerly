// Modalita' `--oauth` del server di prova: lo stesso `/mcp`, protetto da un Authorization Server
// in memoria (discovery, registrazione dinamica, PKCE, token con rotazione, revoca) basato sull'SDK MCP.
// Stampa a log i token emessi e il numero di rinnovi: serve solo al collaudo, non usarlo altrove.
import { randomUUID } from 'node:crypto'
import express from 'express'
import { mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js'
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js'
import { InvalidGrantError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js'

export function oauthApp({ port, ttl = 3600, dcr = true, redirectUri, handleMcp, log = console.log }) {
  const base = new URL(`http://localhost:${port}`)
  const clients = new Map()
  const codes = new Map()
  const access = new Map() // token -> { clientId, expiresAt }
  const refresh = new Map() // token -> clientId
  const stats = { issued: 0, refreshes: 0, revoked: 0 }
  if (!dcr) clients.set('routerly-test', { client_id: 'routerly-test', client_secret: 'routerly-test-secret', redirect_uris: [redirectUri] })

  const issue = (clientId) => {
    const a = `at-${randomUUID()}`, r = `rt-${randomUUID()}`
    access.set(a, { clientId, expiresAt: Math.floor(Date.now() / 1000) + ttl })
    refresh.set(r, clientId)
    stats.issued++
    log(`token emessi: access=${a} refresh=${r}`)
    return { access_token: a, refresh_token: r, token_type: 'bearer', expires_in: ttl }
  }

  const provider = {
    clientsStore: {
      getClient: (id) => clients.get(id),
      ...(dcr ? { registerClient: (c) => { clients.set(c.client_id, c); log(`client registrato: ${c.client_id}`); return c } } : {}),
    },
    async authorize(client, params, res) {
      const code = randomUUID()
      codes.set(code, { clientId: client.client_id, challenge: params.codeChallenge, redirectUri: params.redirectUri, approved: false })
      const q = new URLSearchParams({ code, state: params.state ?? '' })
      res.type('html').send(`<!doctype html><meta charset="utf-8"><title>Consenso di prova</title>
<h1>Consenso di prova</h1><p>Routerly chiede di usare gli strumenti di questo server.</p>
<p><a id="allow" href="/consent?${q}&allow=1">Consenti</a> &nbsp; <a id="deny" href="/consent?${q}">Nega</a></p>`)
    },
    async challengeForAuthorizationCode(_c, code) {
      const c = codes.get(code)
      if (!c?.approved) throw new InvalidGrantError('unknown code')
      return c.challenge
    },
    async exchangeAuthorizationCode(client, code) {
      const c = codes.get(code)
      if (!c?.approved || c.clientId !== client.client_id) throw new InvalidGrantError('unknown code')
      codes.delete(code)
      return issue(client.client_id)
    },
    async exchangeRefreshToken(client, token) {
      if (refresh.get(token) !== client.client_id) throw new InvalidGrantError('refresh token revoked')
      refresh.delete(token) // rotazione
      stats.refreshes++
      log(`rinnovi: ${stats.refreshes}`)
      return issue(client.client_id)
    },
    async verifyAccessToken(token) {
      const t = access.get(token)
      if (!t || t.expiresAt * 1000 < Date.now()) throw new InvalidTokenError('invalid token')
      return { token, clientId: t.clientId, scopes: [], expiresAt: t.expiresAt }
    },
    async revokeToken(_client, { token }) {
      access.delete(token)
      refresh.delete(token)
      stats.revoked++
      log('revoca ricevuta')
    },
  }

  const app = express()
  app.get('/consent', (req, res) => {
    const c = codes.get(req.query.code)
    if (!c) return void res.status(400).send('codice sconosciuto')
    const back = new URL(c.redirectUri)
    if (req.query.allow) { c.approved = true; back.searchParams.set('code', req.query.code) }
    else { codes.delete(req.query.code); back.searchParams.set('error', 'access_denied') }
    if (req.query.state) back.searchParams.set('state', req.query.state)
    res.redirect(back.href)
  })
  // Per il collaudo: stato dei contatori, e "il provider ha tolto l'accesso".
  app.get('/admin/stats', (_req, res) => res.json(stats))
  app.post('/admin/revoke-all', (_req, res) => { access.clear(); refresh.clear(); res.json(stats) })
  app.use(mcpAuthRouter({
    provider, issuerUrl: base, resourceServerUrl: new URL('/mcp', base),
    authorizationOptions: { rateLimit: false }, tokenOptions: { rateLimit: false },
    revocationOptions: { rateLimit: false }, clientRegistrationOptions: { rateLimit: false },
  }))
  app.all('/mcp', requireBearerAuth({ verifier: provider, resourceMetadataUrl: new URL('/.well-known/oauth-protected-resource/mcp', base).href }), express.json(), handleMcp)
  return app
}
