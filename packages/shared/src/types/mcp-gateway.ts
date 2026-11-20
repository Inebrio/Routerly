// ─── MCP gateway: upstream MCP servers reached through Routerly ──────────────
import type { Limit } from './config.js';

/** Scope of an upstream tool: `write` tools act on external systems and are audited. */
export type McpGatewayToolScope = 'read' | 'write';

/** Per-tool switch. Tools are deny-by-default: one that is not listed here is not offered. */
export interface McpGatewayToolConfig {
  enabled: boolean;
  scope: McpGatewayToolScope;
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
  /** Allow loopback/private/link-local upstreams (LAN servers). Default false (SSRF guard). */
  allowPrivateNetwork: boolean;
  createdAt: string;
}

/** What the management API returns: no header values, only their names. */
export type McpServerView = Omit<McpServerConfig, 'headers'> & { headerNames: string[] };

export const MCP_GATEWAY_DEFAULT_TIMEOUT_MS = 30_000;
export const MCP_GATEWAY_DEFAULT_MAX_RESPONSE_BYTES = 1_000_000;
/** Separator between server id and tool name in the tool name clients see. */
export const MCP_GATEWAY_TOOL_SEPARATOR = '__';
