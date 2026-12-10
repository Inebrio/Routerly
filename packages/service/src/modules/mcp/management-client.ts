import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { InjectOptions } from 'fastify'
import { INTERNAL_KEY_PREFIX, type McpAuthContext, type McpManagementApi } from '@routerly/shared'

/**
 * In-process access to the management API for MCP tools (ROUT-1093).
 *
 * A tool calls the real route through `fastify.inject`, so permissions, router scope, validation
 * and audit live in one place. The identity travels as a random key minted for that single request
 * and held only in this module's async context: nothing is stored, logged or reusable, and a key
 * presented from outside (where there is no such context) is simply unknown.
 */

/** Defined in shared, where the router-token rule reserves it. */
export { INTERNAL_KEY_PREFIX }

/** `fastify.inject`, over HTTP the route's own instance and over stdio the server built at boot. */
export type McpDispatch = (options: InjectOptions) => PromiseLike<{ statusCode: number; payload: string }>

interface InternalCall {
  key: string
  userId: string
  /** Absent when the caller is a dashboard session: it acts with its user's role, with no token scope. */
  tokenId?: string
  /** How the original caller authenticated, for the audit trail. */
  via: 'session' | 'api_token' | 'mcp'
  method: string
  url: string
  used: boolean
  /** Set when the call undoes an audit entry (ROUT-1205): the new entry records it, the route checks `expect`. */
  revertOf?: string
  /** Value each field must still hold for the undo to apply (the `after` of the entry), checked under the write. */
  expect?: Record<string, unknown>
  /** Set only by the configuration import (ROUT-1316): the creation routes keep the ids and tokens in the body. */
  configImport?: true
}

const current = new AsyncLocalStorage<InternalCall>()

/**
 * Who the presented internal key stands for, or null. Valid only inside the very request it was
 * minted for (same method and url), and only once.
 */
export function consumeInternalKey(key: string, method: string, url: string): { userId: string; tokenId?: string; via: InternalCall['via']; configImport?: true } | null {
  const call = current.getStore()
  if (!call || call.used) return null
  const given = Buffer.from(key)
  const expected = Buffer.from(call.key)
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null
  if (call.method !== method || call.url !== url) return null
  call.used = true
  return { userId: call.userId, ...(call.tokenId ? { tokenId: call.tokenId } : {}), via: call.via, ...(call.configImport ? { configImport: true as const } : {}) }
}

/**
 * Whether the current request is a step of the configuration import (ROUT-1319). It recreates references the exporting
 * instance already held, so the guard against adding a reference to a model that cannot take traffic does not apply.
 */
export function inConfigImport(): boolean {
  const call = current.getStore()
  return call?.configImport === true && call.used
}

/** The undo being applied by the current request, if any (read by the write routes and recordChange). */
export function currentRevert(): { revertOf: string; expect: Record<string, unknown> } | null {
  const call = current.getStore()
  return call?.revertOf ? { revertOf: call.revertOf, expect: call.expect ?? {} } : null
}

/**
 * Calls a management route in-process as the caller of the current request (ROUT-1205): same
 * permissions, router scope and validation as the original write. Works for sessions and tokens alike.
 */
export async function injectAsCaller(
  dispatch: McpDispatch,
  caller: { userId: string; tokenId?: string; via: InternalCall['via'] },
  request: { method: string; url: string; body?: Record<string, unknown>; revertOf: string; expect: Record<string, unknown> },
): Promise<{ statusCode: number; payload: string }> {
  const key = `${INTERNAL_KEY_PREFIX}${randomBytes(32).toString('hex')}`
  const call: InternalCall = { key, ...caller, method: request.method, url: request.url, used: false, revertOf: request.revertOf, expect: request.expect }
  return current.run(call, async () =>
    dispatch({
      method: request.method as 'PUT' | 'PATCH',
      url: request.url,
      headers: { authorization: `Bearer ${key}` },
      ...(request.body ? { payload: request.body } : {}),
    }),
  )
}

/**
 * Calls a management route in-process for the configuration import (ROUT-1316), as the importing
 * user: same permissions, validation and audit, but a creation route keeps the `id` (and for routers
 * and experiments the `tokens`) given in the body instead of generating them. PUT, PATCH and DELETE
 * (ROUT-1319) are the later steps of an element and the undo of a failed import. Only the
 * config-transfer module calls this; a request from outside never carries the mark.
 */
export async function injectForImport(
  dispatch: McpDispatch,
  caller: { userId: string; tokenId?: string; via: InternalCall['via'] },
  request: { method?: 'POST' | 'PUT' | 'PATCH' | 'DELETE'; url: string; body?: Record<string, unknown> },
): Promise<{ statusCode: number; payload: string }> {
  const method = request.method ?? 'POST'
  const key = `${INTERNAL_KEY_PREFIX}${randomBytes(32).toString('hex')}`
  const call: InternalCall = { key, ...caller, method, url: request.url, used: false, configImport: true }
  return current.run(call, async () =>
    dispatch({ method, url: request.url, headers: { authorization: `Bearer ${key}` }, ...(request.body ? { payload: request.body } : {}) }),
  )
}

/** The only POST that reads (the export builds a document and writes nothing): a read tool may send it. */
const READ_POST_PATH = '/api/config/export'

/** Paths a tool may reach: the management API, minus sign-in, personal and first-run routes. */
function assertAllowedPath(path: string): void {
  const segments = path.split('/')
  const dotSegment = segments.some((s) => {
    const decoded = s.replace(/%2e/gi, '.')
    return decoded === '.' || decoded === '..'
  })
  if (!path.startsWith('/api/') || /[?#\\]/.test(path) || dotSegment || /^\/api\/(auth|me|setup)(\/|$)/.test(path)) {
    throw new Error(`MCP tools cannot call ${path}`)
  }
}

export function createManagementClient(
  dispatch: McpDispatch,
  authCtx: McpAuthContext,
  { allowWrite }: { allowWrite: boolean },
): McpManagementApi {
  return {
    async request(method, path, options = {}) {
      assertAllowedPath(path)
      if (!allowWrite && method !== 'GET' && !(method === 'POST' && path === READ_POST_PATH)) throw new Error(`A read tool cannot send ${method} ${path}`)
      const query = new URLSearchParams(
        Object.entries(options.query ?? {}).filter((e): e is [string, string] => e[1] !== undefined),
      ).toString()
      const url = query ? `${path}?${query}` : path
      const key = `${INTERNAL_KEY_PREFIX}${randomBytes(32).toString('hex')}`
      const call: InternalCall = { key, userId: authCtx.user.id, tokenId: authCtx.token.id, via: 'mcp', method, url, used: false }
      const res = await current.run(call, async () =>
        dispatch({
          method,
          url,
          headers: { authorization: `Bearer ${key}` },
          ...(options.body !== undefined ? { payload: options.body as Record<string, unknown> } : {}),
        }),
      )
      let body: unknown = res.payload
      try {
        body = JSON.parse(res.payload)
      } catch { /* not JSON: hand the text back */ }
      return { status: res.statusCode, body }
    },
  }
}
