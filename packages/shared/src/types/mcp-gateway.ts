// ─── MCP gateway: upstream MCP servers reached through Routerly ──────────────
import type { Limit } from './config.js';
import type { SpendGroupUsage } from './spend-groups.js';

/** Scope of an upstream tool: `write` tools act on external systems and are audited. */
export type McpGatewayToolScope = 'read' | 'write';

/** Per-tool switch. Tools are deny-by-default: one that is not listed here is not offered. */
export interface McpGatewayToolConfig {
  enabled: boolean;
  scope: McpGatewayToolScope;
  /** Security profile for this tool; absent = inherit the server's. */
  securityProfileId?: string | null | undefined;
}

export interface McpDiscoveredTool { name: string; description?: string; inputSchema: unknown }

/**
 * An upstream MCP server (Streamable HTTP). `id` is a slug fixed at creation and is
 * the prefix of the tool names clients see: `<id>__<tool>`. Header values are stored
 * encrypted and never returned by the API (`headerNames` only).
 */
export interface McpServerConfig {
  id: string;
  label: string;
  url: string;
  enabled: boolean;
  /** Stored encrypted (aes-256-gcm); never returned. */
  headers?: Record<string, string>;
  tools: Record<string, McpGatewayToolConfig>;
  /** Tools the upstream advertised at the last discovery. */
  discovered?: { at: string; tools: McpDiscoveredTool[] };
  /** Only the `calls` metric applies to an MCP server. */
  limits?: Limit[];
  timeoutMs: number;
  maxResponseBytes: number;
  /** Security profile (Profiles > Security) applied to arguments and results; null/absent = none. */
  securityProfileId?: string | null;
  /** Catalog entry this server was created from (several servers may share one). */
  catalogId?: string;
  createdAt: string;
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
  limits?: Limit[];
  docsUrl?: string;
  /** Mandatory: only entries reached from a test installation are listed. */
  verified: { at: string; how: string; toolsSeen: string[] };
}

/** What the management API returns: no header values, only their names. */
export type McpServerView = Omit<McpServerConfig, 'headers'> & { headerNames: string[] };

/** Prefix of a gateway secret; it never authenticates anything else. */
export const MCP_GATEWAY_SECRET_PREFIX = 'sk-rt-mcpgw-';

export const MCP_GATEWAY_DEFAULT_TIMEOUT_MS = 30_000;
export const MCP_GATEWAY_DEFAULT_MAX_RESPONSE_BYTES = 1_000_000;
/** Separator between server id and tool name in the tool name clients see. */
export const MCP_GATEWAY_TOOL_SEPARATOR = '__';
