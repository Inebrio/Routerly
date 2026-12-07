import type { McpAuthContext, McpToolResult, RouterConfig } from '@routerly/shared'
import { ConfigUpdateAbort } from '../../config/loader.js'
import { assertRevision, routerRevision } from '../../api/revision.js'

/** Tool-execution-level error result (isError: true), not a protocol-level throw. */
export function errorResult(text: string): McpToolResult {
  return { content: [{ type: 'text', text }], isError: true }
}

/** JSON payload result, the shape every successful tool returns. */
export function jsonResult(value: unknown): McpToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] }
}

/**
 * A management API answer as a tool result: the body as it is on success, otherwise
 * `<status> <code>: <message>` (plus the offending fields) as an isError result.
 */
export function apiResult({ status, body }: { status: number; body: unknown }): McpToolResult {
  if (status < 400) return jsonResult(body)
  const { error, message, fields } = (body && typeof body === 'object' ? body : { message: body }) as {
    error?: string; message?: string; fields?: Array<{ path?: string; message?: string; field?: string; expected?: unknown; current?: unknown }>
  }
  const detail = Array.isArray(fields) ? fields.map((f) => f.path !== undefined
    ? `${f.path}: ${f.message}`
    : `${f.field}: expected ${JSON.stringify(f.expected)}, current ${JSON.stringify(f.current)}`).join('; ') : undefined
  // A revision_conflict carries the current revision (ROUT-1228): the client reads again or retries with it.
  const revision = (body as { revision?: unknown } | null)?.revision
  return errorResult(`${status} ${[error, message].filter(Boolean).join(': ')}${detail ? ` (${detail})` : ''}${typeof revision === 'string' ? ` Current revision: ${revision}` : ''}`)
}

/**
 * Resolve the router a tool call targets.
 *
 * An MCP token belongs to a user, not to a router, so router-scoped tools take
 * an explicit `routerId` (id or name). It stays optional when the token reaches
 * exactly one router: asking for it there would be pure ceremony. Lookup is
 * always against `authCtx.routers`, so a router the user cannot reach is
 * indistinguishable from one that does not exist.
 */
export function resolveRouter(
  authCtx: McpAuthContext,
  routerId?: string,
): { router: RouterConfig } | { error: McpToolResult } {
  if (routerId) {
    const router = authCtx.routers.find(p => p.id === routerId || p.name === routerId)
    if (!router) return { error: errorResult(`Router not found or not accessible: ${routerId}`) }
    return { router }
  }
  if (authCtx.routers.length === 1) return { router: authCtx.routers[0]! }
  if (authCtx.routers.length === 0) {
    return { error: errorResult('This token has access to no router.') }
  }
  const names = authCtx.routers.map(p => p.name).join(', ')
  return {
    error: errorResult(`routerId is required: this token can reach several routers (${names}).`),
  }
}

/** Shared input schema fragment for the router-scoped tools. */
export const ROUTER_ID_PROPERTY = {
  routerId: {
    type: 'string',
    description: 'Router id or name. Optional when the token reaches a single router.',
  },
} as const

/** The optional `revision` of every tool that changes an existing router (ROUT-1228), as on PUT /api/routers/:id. */
export const REVISION_PROPERTY = {
  revision: {
    type: 'string',
    description: 'The router revision you read (list_routers, get_router). If the router changed since, nothing is written and the error is a revision_conflict with the current revision. Omit it to write without the check.',
  },
} as const

/** A malformed or stale `revision` against `router` as the tool's error result (the API's 409 revision_conflict); undefined to go on. */
export function revisionError(sent: unknown, router: RouterConfig): McpToolResult | undefined {
  if (sent !== undefined && typeof sent !== 'string') return errorResult('revision must be a string: the revision read with list_routers or get_router. Nothing was changed.')
  try {
    assertRevision(sent, routerRevision(router))
  } catch (e) {
    if (e instanceof ConfigUpdateAbort) return apiResult(e)
    throw e
  }
  return undefined
}
