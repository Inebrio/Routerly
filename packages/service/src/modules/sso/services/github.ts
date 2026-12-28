import { oauthGet, oauthGetAll } from '../oauth2.js'
import { OidcError } from '../oidc.js'
import { oauthService, validEmail, SsoRefusal } from './base.js'
import { plainError } from '../../../lib/api-error.js'

/** https://docs.github.com/rest/about-the-rest-api/api-versions */
const HEADERS = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' }
const API = 'https://api.github.com'

/** GitHub OAuth app: numeric id, primary verified email, groups `org` and `org/team`. Orgs with OAuth App restrictions are not visible. */
export const github = oauthService({
  type: 'github',
  endpoints: () => ({ authorizationUrl: 'https://github.com/login/oauth/authorize', tokenUrl: 'https://github.com/login/oauth/access_token', userinfoUrl: `${API}/user` }),
  ignoreCase: true,
  async identity(_p, token) {
    const all = (path: string) => oauthGetAll(`${API}${path}?per_page=100`, token, HEADERS)
    const user = await oauthGet(`${API}/user`, token, HEADERS) as { id?: number }
    if (typeof user.id !== 'number') throw new OidcError('GitHub answered without a user id')
    const emails = await all('/user/emails') as Array<{ email?: string; primary?: boolean; verified?: boolean }>
    const email = validEmail(emails.find((e) => e.primary && e.verified)?.email)
    if (!email) throw new SsoRefusal(plainError('sso_failed', 'No verified email on the GitHub account'))
    const orgs = await all('/user/orgs') as Array<{ login?: string }>
    const teams = await all('/user/teams') as Array<{ slug?: string; organization?: { login?: string } }>
    const groups = [...orgs.flatMap((o) => (o.login ? [o.login] : [])), ...teams.flatMap((t) => (t.slug && t.organization?.login ? [`${t.organization.login}/${t.slug}`] : []))]
    return { externalId: String(user.id), email, groups }
  },
})
