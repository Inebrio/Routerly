import { oidcService, standardIdentity, SsoRefusal } from './base.js'
import { groupsOf } from '../mapping.js'

const GRAPH_URL = 'https://graph.microsoft.com/v1.0/me/getMemberGroups'
const OVERAGE = 'The user belongs to too many Microsoft Entra groups for the token to list them. In the app registration add the delegated permission GroupMember.Read.All, grant admin consent and add GroupMember.Read.All to the scopes of this sign-in system'

/** Group object ids from Microsoft Graph, for tokens that cannot list them. Any failure refuses the login: never a default role. */
async function graphGroups(accessToken: string | undefined): Promise<string[]> {
  const refuse = (why: string) => new SsoRefusal('sso_groups_overage', `${OVERAGE} (Microsoft Graph: ${why})`)
  if (!accessToken) throw refuse('no access token')
  let body: { value?: unknown }
  try {
    const res = await fetch(GRAPH_URL, { method: 'POST', headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ securityEnabledOnly: false }), redirect: 'error', signal: AbortSignal.timeout(5000) })
    if (!res.ok) throw refuse(`HTTP ${res.status}`)
    body = await res.json() as { value?: unknown }
  } catch (err) {
    if (err instanceof SsoRefusal) throw err
    throw refuse('no usable answer')
  }
  if (!Array.isArray(body.value)) throw refuse('no usable answer')
  return groupsOf(body as Record<string, unknown>, 'value')
}

/**
 * Microsoft Entra ID (https://learn.microsoft.com/entra/identity-platform/id-token-claims-reference): the tenant is
 * fixed, the identity is `oid` (never email or user name), the groups are object ids.
 */
export const microsoft = oidcService({
  type: 'microsoft',
  issuer: (p) => `https://login.microsoftonline.com/${p['tenantId']}/v2.0`,
  ignoreCase: true,
  async identity(p, claims, accessToken) {
    if (String(claims['tid'] ?? '').toLowerCase() !== p.params['tenantId']!.toLowerCase()) throw new SsoRefusal('sso_failed', 'The ID token belongs to another Microsoft Entra tenant')
    const oid = claims['oid']
    if (typeof oid !== 'string' || !oid) throw new SsoRefusal('sso_failed', 'The ID token has no oid claim')
    const names = claims['_claim_names'] as Record<string, unknown> | undefined
    // Overage is about the `groups` claim only: another configured claim (app roles) is complete.
    const overage = (p.groupsClaim ?? 'groups') === 'groups' && (names?.['groups'] !== undefined || claims['hasgroups'] === true)
    const base = standardIdentity(p, claims)
    return { ...base, externalId: oid, groups: overage ? await graphGroups(accessToken) : base.groups }
  },
})
