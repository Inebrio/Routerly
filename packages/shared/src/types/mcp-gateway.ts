// ─── MCP gateway: upstream MCP servers reached through Routerly ──────────────
import type { Limit } from './config.js';
import type { SpendGroupUsage } from './spend-groups.js';

/** Scope of an upstream tool: `write` tools act on external systems and are audited. */
export type McpGatewayToolScope = 'read' | 'write';

/** Per-tool switch. Tools are deny-by-default: one that is not listed here is not offered. */
export interface McpGatewayToolConfig {
  enabled: boolean;
  scope: McpGatewayToolScope;
}

export interface McpDiscoveredTool { name: string; description?: string; inputSchema: unknown }

/**
 * An upstream MCP server: Streamable HTTP, or a local stdio process Routerly starts (ROUT-829).
 * `id` is a slug fixed at creation and is the prefix of the tool names clients see:
 * `<id>__<tool>`. Header and environment values are stored encrypted and never returned by the
 * API (names only).
 */
export interface McpServerConfig {
  id: string;
  label: string;
  /** Fixed at creation. */
  transport: McpTransport;
  /** `http` only. */
  url?: string;
  /** `stdio` only: what to run. */
  stdio?: McpStdioConfig;
  enabled: boolean;
  /** Stored encrypted (aes-256-gcm); never returned. */
  headers?: Record<string, string>;
  /** Set = Routerly signs in to this server with MCP OAuth and adds `Authorization` itself. */
  auth?: McpOAuthConfig;
  tools: Record<string, McpGatewayToolConfig>;
  /** Tools the upstream advertised at the last discovery. */
  discovered?: { at: string; tools: McpDiscoveredTool[] };
  timeoutMs: number;
  maxResponseBytes: number;
  /** Catalog entry this server was created from (several servers may share one). */
  catalogId?: string;
  createdAt: string;
}

/** What the administrator chooses for OAuth. Empty fields = registration is automatic (RFC 7591). */
export interface McpOAuthConfig {
  type: 'oauth';
  clientId?: string;
  /** Stored encrypted; never returned. */
  clientSecret?: string;
  scope?: string;
}

/** The authorization of one server (`config/mcp-oauth.json`, 0600). Tokens and client secret are encrypted. */
export interface McpOAuthState {
  /** New on every connection: a refresh that started before it is thrown away. */
  generation: string;
  status: 'connected' | 'reauth_required';
  authorizationServerUrl: string;
  /** Authorization server metadata (public), kept for refresh and revocation. */
  metadata?: Record<string, unknown>;
  resource?: string;
  client: { id: string; secret?: string; dynamic: boolean };
  accessToken?: string;
  refreshToken?: string;
  issuedAt: number;
  expiresAt?: number;
  scopes?: string;
  connectedAt: string;
  connectedBy: { id: string; email: string };
}

export type McpOAuthStatus = 'not_connected' | 'connected' | 'reauth_required';

/** What the management API says about a server's authorization: never a token, a secret or a state value. */
export interface McpOAuthStatusView {
  status: McpOAuthStatus;
  issuer?: string;
  scopes?: string;
  connectedAt?: string;
  connectedBy?: string;
  expiresAt?: string;
  client?: 'dynamic' | 'manual';
}

/** One client credential of a gateway. The value is shown once at creation; only its SHA-256 is stored. */
export interface McpGatewaySecret {
  id: string;
  name: string;
  secretHash: string;
  /** First characters of the value, to recognise it. */
  snippet: string;
  createdAt: string;
  expiresAt?: string;
  lastUsedAt?: string;
  /** Narrows the gateway's exposure: server id -> tool names. Absent = the whole gateway. */
  scope?: Record<string, string[]>;
  /** Only the `calls` metric applies. */
  limits?: Limit[];
}

export type McpGatewayAccess = 'secrets' | 'open';

/**
 * A named endpoint offered to MCP clients (`POST /mcp/gateways/:id`). `exposes` maps a server
 * id to the tools offered (a subset of those switched on at the server).
 * `access: 'open'` needs no credential and is only ever chosen explicitly.
 */
export interface McpGatewayConfig {
  id: string;
  label: string;
  enabled: boolean;
  access: McpGatewayAccess;
  /** Servers that belong to this gateway; `exposes` holds the tools offered for each (ROUT-1354). */
  servers: string[];
  exposes: Record<string, string[]>;
  secrets: McpGatewaySecret[];
  createdAt: string;
}

/** A secret as the API returns it: no hash, plus the consumption of its limits (one entry per limit, same order). */
export type McpGatewaySecretView = Omit<McpGatewaySecret, 'secretHash'> & { usage: SpendGroupUsage[] };
export type McpGatewayView = Omit<McpGatewayConfig, 'secrets'> & { secrets: McpGatewaySecretView[]; endpoint: string };

/** A well-known MCP server that can be mapped onto one or more configured servers. */
export interface McpCatalogEntry {
  id: string;
  name: string;
  description: { en: string; it: string };
  url: string;
  /** Headers the server needs; `howToGet` explains where the value comes from. */
  headers: Array<{ name: string; required: boolean; howToGet: { en: string; it: string } }>;
  /** Suggested tool switches (name -> scope). */
  tools: Record<string, McpGatewayToolScope>;
  docsUrl?: string;
  /** The server asks for OAuth sign-in instead of a header. */
  auth?: 'oauth';
  /** Mandatory: only entries reached from a test installation are listed. */
  verified: { at: string; how: string; toolsSeen: string[] };
}

export type McpTransport = 'http' | 'stdio';

/** A local process, written as any MCP client writes it: executable, arguments, environment. No shell. */
export interface McpStdioConfig {
  command: string;
  args: string[];
  /** Stored encrypted; never returned. */
  env?: Record<string, string>;
}

export type McpStdioView = Omit<McpStdioConfig, 'env'> & { envNames: string[] };

/** What the management API returns: no header or environment values, only their names. */
export type McpServerView = Omit<McpServerConfig, 'headers' | 'stdio' | 'auth'> & {
  headerNames: string[];
  stdio?: McpStdioView;
  auth?: Omit<McpOAuthConfig, 'clientSecret'> & { hasClientSecret: boolean };
  /** Present only when `auth` is set. */
  oauth?: McpOAuthStatusView;
};

/** Prefix of a gateway secret; it never authenticates anything else. */
export const MCP_GATEWAY_SECRET_PREFIX = 'sk-rt-mcpgw-';

export const MCP_GATEWAY_DEFAULT_TIMEOUT_MS = 30_000;
export const MCP_GATEWAY_DEFAULT_MAX_RESPONSE_BYTES = 1_000_000;
/** Separator between server id and tool name in the tool name clients see. */
export const MCP_GATEWAY_TOOL_SEPARATOR = '__';
