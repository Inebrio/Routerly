import { isIP } from 'node:net'
import type { ConnectionOptions } from 'node:tls'
import { Client, type Entry, FilterParser, ResultCodeError } from 'ldapts'
import type { ApiErrorReason, SsoProvider, SsoTypeId } from '@routerly/shared'
import { ssoTypeOf } from '@routerly/shared'
import { OidcError } from '../oidc.js'
import { apiError } from '../../../lib/api-error.js'
import { secretOf, SsoRefusal, validEmail, type Identity, type PasswordService } from './base.js'

/**
 * LDAP and Active Directory sign-in (ROUT-825): bind with the service account, find the one user entry,
 * bind with its DN and the password typed. `clientId`/`clientSecret` hold the bind DN and bind password.
 */

const TIMEOUT_MS = 5_000
/** "The server cannot do it now" result codes: busy, unavailable. */
const BUSY = [51, 52]

/** RFC 4515: a value inside a search filter. */
export const escapeFilter = (v: string): string => v.replace(/[\\*()\0]/g, (c) => `\\${c.charCodeAt(0).toString(16).padStart(2, '0')}`)

/** Value of the first RDN of a DN (`cn=Admins,ou=g` is `Admins`), DN escapes resolved. */
export function firstRdnValue(dn: string): string {
  const first = /^[^=]+=((?:\\.|[^,+\\])*)/.exec(dn)?.[1]
  if (first === undefined) return dn
  const bytes = first.replace(/\\([0-9a-fA-F]{2})|\\(.)|([^\\]+)/g, (_m, hex: string, ch: string, plain: string) =>
    hex ? String.fromCharCode(parseInt(hex, 16)) : Buffer.from(ch ?? plain, 'utf8').toString('latin1'))
  return Buffer.from(bytes, 'latin1').toString('utf8')
}

/** Active Directory `objectGUID`: the first three groups are little-endian. */
export function guidString(b: Buffer): string {
  const hex = (from: number, to: number, little = false) => {
    const part = Buffer.from(b.subarray(from, to))
    return (little ? part.reverse() : part).toString('hex')
  }
  return [hex(0, 4, true), hex(4, 6, true), hex(6, 8, true), hex(8, 10), hex(10, 16)].join('-')
}

/** Values of an attribute, whatever the letter case the server answers with. */
function values(e: Entry, name: string): Array<string | Buffer> {
  const key = Object.keys(e).find((k) => k !== 'dn' && k.toLowerCase() === name.toLowerCase())
  const v = key ? e[key] : undefined
  return v === undefined ? [] : Array.isArray(v) ? v : [v]
}

/** The step of a connection the directory refused: one sentence of the error catalog each. */
type DirectoryStep = Exclude<Extract<ApiErrorReason, `sso_directory_${string}`>, 'sso_directory_unreachable'>

/** Node joins failed IPv4 and IPv6 attempts in an AggregateError with an empty message: the code remains. */
const causeOf = (err: unknown): string => (err as Error).message.trim() || ((err as NodeJS.ErrnoException).code ?? 'ETIMEDOUT')

/** We did not reach the directory, or it cannot answer now: only the cause counts. */
function unreachable(err: unknown): Error {
  if (err instanceof OidcError || err instanceof SsoRefusal) return err
  return new OidcError(apiError('sso_directory_unreachable', { cause: causeOf(err) }))
}

/** The directory answered with an error: configuration problem, `what` names it. Anything else: `unreachable`. */
function directoryError(err: unknown, what: DirectoryStep): Error {
  if (err instanceof ResultCodeError && !BUSY.includes(err.code)) return new OidcError(apiError(what, { detail: causeOf(err) }))
  return unreachable(err)
}

/**
 * Saved filters are checked by `normalizeSsoParams`; configurations saved before that check are caught here,
 * before connecting: a filter the parser refuses is a configuration error, never "unreachable".
 * The placeholder is replaced by a sample, so the message never carries what the user typed.
 */
function checkFilters(p: SsoProvider): void {
  for (const [key, what] of [['userFilter', 'sso_directory_user_filter'], ['groupFilter', 'sso_directory_group_filter']] as const) {
    if (key === 'groupFilter' && !p.params['groupBaseDn']) continue
    try { FilterParser.parseString(p.params[key]!.replaceAll('{username}', 'x').replaceAll('{dn}', 'x')) } catch (err) {
      throw new OidcError(apiError(what, { detail: (err as Error).message.replace(/:.*$/, '') }))
    }
  }
}

const step = async <T>(what: DirectoryStep, run: () => Promise<T>): Promise<T> => {
  try { return await run() } catch (err) { throw directoryError(err, what) }
}

/** The TLS handshake of STARTTLS has no timeout of its own in ldapts. */
async function withDeadline<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([work, new Promise<never>((_r, reject) => { timer = setTimeout(() => reject(new Error('ETIMEDOUT')), TIMEOUT_MS) })])
  } finally { clearTimeout(timer) }
}

interface Connection {
  bind(dn: string, password: string): Promise<void>
  search(base: string, options: Parameters<Client['search']>[1]): Promise<Entry[]>
}

/** Opens the connection with the configured protection, runs `use`, always closes. Never falls back to plain text. */
async function connected<T>(p: SsoProvider, use: (c: Connection) => Promise<T>): Promise<T> {
  const url = new URL(p.params['serverUrl']!)
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const ca = p.params['caCertificate']
  const tls: ConnectionOptions = { host, ...(isIP(host) ? {} : { servername: host }), ...(ca ? { ca } : {}) }
  const secure = url.protocol === 'ldaps:'
  const startTls = !secure && p.params['security'] !== 'none'
  // ldapts treats any tlsOptions as "TLS from the first byte": only for ldaps://.
  const client = new Client({ url: p.params['serverUrl']!, timeout: TIMEOUT_MS, connectTimeout: TIMEOUT_MS, ...(secure ? { tlsOptions: tls } : {}) })
  /** ldapts reconnects on its own, in plain text: after STARTTLS a dropped connection must end the attempt. */
  const alive = () => { if (startTls && !client.isConnected) throw new Error('ECONNRESET') }
  try {
    if (startTls) await step('sso_directory_starttls', () => withDeadline(client.startTLS({ ...tls })))
    return await use({
      bind: async (dn, password) => { alive(); await client.bind(dn, password) },
      search: async (base, options) => { alive(); return (await client.search(base, options)).searchEntries },
    })
  } finally {
    await client.unbind().catch(() => {})
  }
}

const serviceBind = (p: SsoProvider, c: Connection) => step('sso_directory_bind', () => c.bind(p.clientId, secretOf(p) ?? ''))

async function userBind(c: Connection, dn: string, password: string): Promise<void> {
  try { await c.bind(dn, password) } catch (err) {
    // Any refusal of the user bind (wrong password, disabled or locked account) reads the same.
    if (err instanceof ResultCodeError && !BUSY.includes(err.code)) throw new SsoRefusal(apiError('sso_invalid_credentials'))
    throw unreachable(err)
  }
}

export function ldapService(type: SsoTypeId): PasswordService {
  return {
    type,
    ignoreCase: true,
    async authenticate(p, username, password, hide): Promise<Identity> {
      const bindPassword = secretOf(p)
      hide(password, bindPassword)
      // A bind with an empty password is anonymous and succeeds (RFC 4513): refuse before connecting.
      if (!username || !password || !bindPassword) throw new SsoRefusal(apiError('sso_invalid_credentials'))
      const idField = p.params['idField']!
      const emailField = p.params['emailField']!
      const memberAttribute = p.groupsClaim ?? ssoTypeOf(p.type)!.defaultGroupsClaim
      const groupBase = p.params['groupBaseDn']
      checkFilters(p)
      return connected(p, async (c) => {
        await serviceBind(p, c)
        const found = await step('sso_directory_user_search', () => c.search(p.params['baseDn']!, {
          scope: 'sub',
          filter: p.params['userFilter']!.replaceAll('{username}', () => escapeFilter(username)),
          attributes: [idField, emailField, ...(groupBase ? [] : [memberAttribute])],
          explicitBufferAttributes: idField.toLowerCase() === 'objectguid' ? [idField] : [],
          sizeLimit: 2,
        }))
        // Not found and not unique read like a wrong password: nothing tells which accounts exist.
        if (found.length !== 1) throw new SsoRefusal(apiError('sso_invalid_credentials'))
        const entry = found[0]!
        await userBind(c, entry.dn, password)

        const raw = values(entry, idField)[0]
        const externalId = Buffer.isBuffer(raw) ? (raw.length === 16 && idField.toLowerCase() === 'objectguid' ? guidString(raw) : raw.toString('hex')) : raw
        if (!externalId) throw new SsoRefusal(apiError('sso_attribute_missing', { attribute: idField }))
        const email = validEmail(String(values(entry, emailField)[0] ?? ''))

        let groups: string[]
        if (groupBase) {
          // A failed group read is an error, never "no groups": that would suspend the account.
          await serviceBind(p, c)
          const list = await step('sso_directory_group_search', () => c.search(groupBase, {
            scope: 'sub',
            filter: p.params['groupFilter']!.replaceAll('{dn}', () => escapeFilter(entry.dn)),
            attributes: ['cn'],
          }))
          groups = list.map((g) => String(values(g, 'cn')[0] ?? firstRdnValue(g.dn)))
        } else {
          groups = values(entry, memberAttribute).map((v) => firstRdnValue(String(v)))
        }
        return { externalId, ...(email ? { email } : {}), groups }
      })
    },
    async test(p) {
      const bindPassword = secretOf(p)
      if (!bindPassword) throw new OidcError(apiError('sso_bind_password_missing'))
      checkFilters(p)
      return connected(p, async (c) => {
        await serviceBind(p, c)
        await step('sso_directory_base_dn', () => c.search(p.params['baseDn']!, { scope: 'base', attributes: ['1.1'] }))
        const groupBase = p.params['groupBaseDn']
        if (groupBase) await step('sso_directory_group_base_dn', () => c.search(groupBase, { scope: 'base', attributes: ['1.1'] }))
        return { reason: groupBase ? 'sso_test_directory_groups' : 'sso_test_directory', params: {} }
      })
    },
  }
}

export const ldap = ldapService('ldap')
export const activeDirectory = ldapService('active-directory')
