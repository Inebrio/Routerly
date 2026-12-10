// ─── MCP (Model Context Protocol) types ──────────────────────────────────────

import type { AccessToken, Permission, RouterConfig } from './config.js';

/**
 * Auth context resolved from a user's MCP token.
 *
 * An MCP token belongs to a user, not to a router: every tool therefore runs
 * with that user's dashboard permissions and can only touch the routers the
 * user has access to.
 */
export interface McpAuthContext {
  user: { id: string; email: string; roleId: string };
  /** Permissions of the user's role, resolved at request time. */
  permissions: Permission[];
  /** Routers the token owner may act on. Never the full router list. */
  routers: RouterConfig[];
  token: AccessToken;
  /** How the client reached the server. Absent = http (the gateway's own process); stdio runs in a separate process whose in-memory state is empty (ROUT-1098). */
  transport?: 'http' | 'stdio';
}

/** Result returned by an MCP tool handler. Secret-free by contract. */
export interface McpToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

/** A single MCP tool exposed to MCP-capable clients. */
export interface McpTool {
  name: string;
  description: string;
  /** JSON Schema (zod-to-json-schema output) describing the tool input. */
  inputSchema: unknown;
  /** Descriptive only: 'write' tools mutate configuration. The gate is `permission`. */
  scope: 'read' | 'write';
  /** Dashboard permission the token owner must hold for this tool to be listed or callable. */
  permission: Permission;
  /** Other permissions that also open the tool: the equivalent of `requirePerm`'s `alsoAllowed` on a route. */
  alsoAllowed?: Permission[];
  /** What the audit keeps of a write tool's result; the whole result when absent. */
  auditResult?(outcome: unknown): unknown;
  handler(input: unknown, authCtx: McpAuthContext, api: McpManagementApi): Promise<McpToolResult>;
}

export type McpHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/**
 * The management API as an MCP tool sees it: called in-process with the identity of the caller's
 * token (permissions = token scope ∩ owner's role, the owner's routers), under the same rules as an
 * API token. Read tools may only GET (and POST the configuration export, which writes nothing).
 */
export interface McpManagementApi {
  request(
    method: McpHttpMethod,
    path: string,
    options?: { query?: Record<string, string | undefined>; body?: unknown },
  ): Promise<{ status: number; body: unknown }>;
}

/** Which tokens can use a tool: every MCP token of a user who holds the permission, or only one that names it in its scope. */
export type McpToolAccessKind = 'every-token' | 'scoped-token';
