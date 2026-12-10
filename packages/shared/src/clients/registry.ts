import { needsAllowHttp } from './address-reach.js';
import type { McpTransport } from '../types/mcp-gateway.js';

export type SupportState = 'documented' | 'auto-configurable' | 'launchable' | 'partial' | 'stale';
export type WireFormat = 'openai' | 'anthropic';

/**
 * How a client can reach Routerly.
 *
 * `llm`: it can be pointed at the gateway as an OpenAI/Anthropic endpoint.
 * `mcp`: it can consume Routerly's MCP server (see docs/concepts/mcp.md).
 *
 * They are independent: Continue has no verified MCP wiring here and is `llm`
 * only. Claude Desktop has both: MCP through its config file, `llm` through the
 * Cowork third-party inference gateway setting.
 */
export type ConnectMode = 'llm' | 'mcp';

export interface ClientMeta {
  id: string;
  label: string;
  supportState: SupportState;
  wireFormat: WireFormat;
  docSlug: string;
  configKind: 'env' | 'toml' | 'json' | 'yaml' | 'ui';
  configPathHint: string;
  /** Modes this client can use, in the order the UI should present them. */
  modes: readonly ConnectMode[];
}

export const CLIENT_REGISTRY: readonly ClientMeta[] = [
  {
    id: 'claude-code',
    label: 'Claude Code',
    supportState: 'auto-configurable',
    wireFormat: 'anthropic',
    docSlug: 'integrations/clients/claude-code',
    configKind: 'json',
    configPathHint: '~/.claude/settings.json',
    modes: ['llm', 'mcp'],
  },
  {
    id: 'claude-desktop',
    label: 'Claude Desktop',
    supportState: 'documented',
    wireFormat: 'anthropic',
    docSlug: 'integrations/clients/claude-desktop',
    configKind: 'json',
    configPathHint: '~/Library/Application Support/Claude/claude_desktop_config.json',
    // `llm` is the Cowork third-party inference setup (a gateway URL and key
    // entered in the app's UI, no file), `mcp` is the config file above.
    modes: ['llm', 'mcp'],
  },
  {
    id: 'codex',
    label: 'Codex',
    supportState: 'auto-configurable',
    wireFormat: 'openai',
    docSlug: 'integrations/clients/codex',
    configKind: 'toml',
    configPathHint: '~/.codex/config.toml',
    modes: ['llm', 'mcp'],
  },
  {
    id: 'chatgpt-desktop',
    label: 'ChatGPT Desktop',
    supportState: 'auto-configurable',
    wireFormat: 'openai',
    docSlug: 'integrations/clients/chatgpt-desktop',
    configKind: 'toml',
    configPathHint: '~/.codex/config.toml',
    // The app's Codex mode reads the same config.toml as the Codex CLI. Its
    // chat mode is not documented as routable, so it is not listed.
    modes: ['llm', 'mcp'],
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    supportState: 'auto-configurable',
    wireFormat: 'openai',
    docSlug: 'integrations/clients/opencode',
    configKind: 'json',
    configPathHint: '~/.config/opencode/opencode.json',
    modes: ['llm', 'mcp'],
  },
  {
    id: 'openclaw',
    label: 'OpenClaw',
    supportState: 'documented',
    wireFormat: 'openai',
    docSlug: 'integrations/openclaw',
    configKind: 'json',
    configPathHint: '~/.openclaw/openclaw.json',
    modes: ['llm', 'mcp'],
  },
  {
    id: 'continue',
    label: 'Continue',
    supportState: 'auto-configurable',
    wireFormat: 'openai',
    docSlug: 'integrations/clients/continue',
    configKind: 'yaml',
    configPathHint: '~/.continue/config.yaml',
    modes: ['llm'],
  },
  {
    id: 'cursor',
    label: 'Cursor',
    supportState: 'documented',
    wireFormat: 'openai',
    docSlug: 'integrations/cursor',
    configKind: 'ui',
    configPathHint: 'Cursor Settings > Models, no file',
    // The LLM side is UI-only, the MCP side is a file: ~/.cursor/mcp.json.
    modes: ['llm', 'mcp'],
  },
  {
    id: 'cline',
    label: 'Cline',
    supportState: 'documented',
    wireFormat: 'openai',
    docSlug: 'integrations/clients/cline',
    configKind: 'ui',
    configPathHint: 'VS Code Settings (Cline panel), no file',
    // MCP lives in ~/.cline/mcp.json, or in the panel's "Configure MCP Servers".
    modes: ['llm', 'mcp'],
  },
  {
    id: 'zed',
    label: 'Zed',
    supportState: 'documented',
    wireFormat: 'openai',
    docSlug: 'integrations/clients/zed',
    configKind: 'json',
    configPathHint: '~/.config/zed/settings.json',
    // MCP servers live in the same settings.json, under `context_servers`.
    modes: ['llm', 'mcp'],
  },
  {
    id: 'generic-openai',
    label: 'Any OpenAI SDK app',
    supportState: 'documented',
    wireFormat: 'openai',
    docSlug: 'integrations/generic-openai',
    configKind: 'env',
    configPathHint: 'Environment variables, no file',
    modes: ['llm'],
  },
  {
    id: 'generic-anthropic',
    label: 'Any Anthropic SDK app',
    supportState: 'documented',
    wireFormat: 'anthropic',
    docSlug: 'integrations/generic-anthropic',
    configKind: 'env',
    configPathHint: 'Environment variables, no file',
    modes: ['llm'],
  },
  {
    id: 'microsoft-copilot',
    label: 'Microsoft 365 Copilot',
    supportState: 'documented',
    wireFormat: 'openai',
    docSlug: 'integrations/microsoft-copilot-desktop',
    configKind: 'env',
    configPathHint: 'tools/microsoft-copilot-agent/.env',
    // Only the custom engine agent of tools/microsoft-copilot-agent reaches
    // Routerly; Copilot itself has no endpoint setting to point at it.
    modes: ['llm'],
  },
];

/**
 * Virtual model id that hands the model choice back to Routerly's router.
 * The snippets below embed it wherever a client insists on a model name.
 */
export const AUTO_MODEL = 'routerly/ada';

/**
 * Environment Claude Code needs besides the address and the token: with it the client says what each request
 * is (`x-claude-code-request-class`), so Routerly tells accessory requests from work (ROUT-1110).
 */
export const CLAUDE_CODE_ENV = { CLAUDE_CODE_GATEWAY_HINT_HEADERS: '1' } as const;

/** Strips a trailing slash so `${root}/v1` never doubles up. */
function normalize(baseUrl: string): string {
  return baseUrl.replace(/\/$/, '');
}

/**
 * Builds the config snippet that points a client's LLM traffic at Routerly:
 * what `clients configure` writes, and what the dashboard shows with a
 * placeholder token.
 *
 * Dispatch is per client id, not per `configKind`: two clients can share a
 * format and still expect completely different keys (opencode.json and
 * openclaw.json are both JSON and have nothing else in common). Every shape
 * below was verified against that client's own documentation; see the CLI
 * writer in packages/cli/src/clients/ for the ones that are auto-configurable.
 */
export function buildSnippet(meta: ClientMeta, baseUrl: string, token: string): string {
  const root = normalize(baseUrl);
  const v1 = `${root}/v1`;

  switch (meta.id) {
    case 'claude-code': {
      // Environment overrides live under an "env" object in settings.json.
      // ANTHROPIC_AUTH_TOKEN sends `Authorization: Bearer`, which is what
      // Routerly's inbound auth reads; ANTHROPIC_API_KEY sends X-Api-Key.
      return JSON.stringify({ env: { ANTHROPIC_BASE_URL: root, ANTHROPIC_AUTH_TOKEN: token, ...CLAUDE_CODE_ENV } }, null, 2);
    }
    case 'claude-desktop': {
      // Cowork on third-party platforms: the gateway root, no /v1 (the app
      // appends /v1/messages and /v1/models itself), and a router token.
      return [
        'Claude Desktop > Developer > Configure third-party inference (Cowork 3P):',
        '1. Inference provider: Gateway.',
        `2. Gateway base URL: ${root}`,
        `3. Gateway API key: ${token}`,
        '4. Apply and restart the app, then pick a model from the picker.',
      ].join('\n');
    }
    case 'codex':
    case 'chatgpt-desktop': {
      return [
        'model_provider = "routerly"',
        '',
        '[model_providers.routerly]',
        'name = "Routerly"',
        `base_url = "${v1}"`,
        'wire_api = "responses"',
        `experimental_bearer_token = "${token}"`,
      ].join('\n');
    }
    case 'opencode': {
      // OpenCode custom-provider format. The provider id is `routerly`, not
      // meta.id, to avoid colliding with OpenCode's built-in providers.
      return JSON.stringify(
        {
          $schema: 'https://opencode.ai/config.json',
          provider: {
            routerly: {
              npm: '@ai-sdk/openai-compatible',
              name: 'Routerly',
              options: { baseURL: v1, apiKey: token },
              models: { 'routerly/ada': { name: 'Routerly (auto-routed)' } },
            },
          },
        },
        null,
        2
      );
    }
    case 'openclaw': {
      // openclaw.json: custom providers live under models.providers.<id>, and
      // an agent selects one with the "<provider>/<model id>" reference. The
      // model id is `ada`, so the reference reads `routerly/ada`, Routerly's
      // own auto-routing sentinel. OpenClaw's schema requires `name` on every
      // model entry and rejects the whole config without it.
      return JSON.stringify(
        {
          models: {
            providers: {
              routerly: { baseUrl: v1, apiKey: token, models: [{ id: 'ada', name: 'ada' }] },
            },
          },
          agents: { defaults: { model: { primary: 'routerly/ada' } } },
        },
        null,
        2
      );
    }
    case 'continue': {
      return [
        'name: Routerly',
        'version: 0.0.1',
        'schema: v1',
        '',
        'models:',
        '  - name: Routerly (auto-routed)',
        '    provider: openai',
        '    model: routerly/ada',
        `    apiBase: ${v1}`,
        `    apiKey: ${token}`,
      ].join('\n');
    }
    case 'zed': {
      // Zed never stores provider keys in settings.json: they go into the
      // system keychain via the agent settings UI, or into the
      // <PROVIDER>_API_KEY environment variable. The file only declares the
      // endpoint and the models it offers.
      return JSON.stringify(
        {
          language_models: {
            openai_compatible: {
              Routerly: {
                api_url: v1,
                available_models: [
                  { name: 'routerly/ada', display_name: 'Routerly (auto-routed)', max_tokens: 128000 },
                ],
              },
            },
          },
        },
        null,
        2
      );
    }
    case 'cursor': {
      return [
        'Cursor Settings > Models:',
        `1. Paste ${token} into the OpenAI API Key field.`,
        `2. Enable Override OpenAI Base URL and set it to ${v1}.`,
        '3. Click Verify.',
      ].join('\n');
    }
    case 'cline': {
      return [
        'Cline panel > settings (gear icon):',
        '1. API Provider: OpenAI Compatible.',
        `2. Base URL: ${v1}`,
        `3. API Key: ${token}`,
        '4. Model ID: routerly/ada, or any model registered in your router.',
      ].join('\n');
    }
    case 'microsoft-copilot': {
      // Read by the custom engine agent in tools/microsoft-copilot-agent. The
      // Entra app and the admin upload that make it reachable are in the docs.
      return [`ROUTERLY_BASE_URL=${root}`, `ROUTERLY_TOKEN=${token}`, `ROUTERLY_MODEL=${AUTO_MODEL}`].join('\n');
    }
    default: {
      // Any other SDK app: the two environment variables its official SDK reads.
      if (meta.wireFormat === 'anthropic') {
        return `ANTHROPIC_BASE_URL=${root}\nANTHROPIC_AUTH_TOKEN=${token}`;
      }
      return `OPENAI_BASE_URL=${v1}\nOPENAI_API_KEY=${token}`;
    }
  }
}

/**
 * Builds the snippet that wires a client to Routerly's MCP server, for the
 * clients whose MCP configuration was verified against their own docs
 * (`modes` contains `mcp`). Returns `''` for the others, so a caller can
 * simply hide the section.
 *
 * `mcpToken` is a personal MCP token (`sk-rt-mcp-…`), never a router token:
 * the MCP surface only accepts the former.
 *
 * `transport` picks between the network snippet (`http`, the default: the
 * client connects to the endpoint) and the local one (`stdio`: the client
 * spawns `routerly mcp serve` on this machine). The stdio output ignores
 * `baseUrl`; `needsAllowHttp` decides the mcp-remote flag for Claude Desktop.
 */
export function buildMcpSnippet(meta: ClientMeta, baseUrl: string, mcpToken: string, transport: McpTransport = 'http'): string {
  if (!meta.modes.includes('mcp')) return '';

  if (transport === 'stdio') return buildMcpStdioSnippet(meta, mcpToken);

  const endpoint = `${normalize(baseUrl)}/mcp`;

  switch (meta.id) {
    case 'claude-code': {
      return `claude mcp add --transport http routerly ${endpoint} \\\n  --header "Authorization: Bearer ${mcpToken}"`;
    }
    case 'claude-desktop': {
      // The desktop app cannot speak to a remote URL by itself, so it spawns
      // mcp-remote, which bridges stdio to the endpoint. The token lives in
      // the env (no spaces allowed in args, and never a fixed PATH: it would
      // break Windows and Linux).
      const args = ['-y', 'mcp-remote', endpoint];
      if (needsAllowHttp(`${normalize(baseUrl)}`)) args.push('--allow-http');
      args.push('--header', 'Authorization:${ROUTERLY_MCP_AUTH}');
      return JSON.stringify(
        {
          mcpServers: {
            routerly: {
              command: 'npx',
              args,
              env: { ROUTERLY_MCP_AUTH: `Bearer ${mcpToken}` },
            },
          },
        },
        null,
        2
      );
    }
    case 'chatgpt-desktop': {
      // Same config.toml as Codex. The header is static: a GUI app does not
      // inherit the shell variables that the `codex` snippet relies on.
      return [
        '[mcp_servers.routerly]',
        `url = "${endpoint}"`,
        `http_headers = { Authorization = "Bearer ${mcpToken}" }`,
      ].join('\n');
    }
    case 'codex': {
      return [
        `# export ROUTERLY_MCP_TOKEN="${mcpToken}" in your shell first`,
        '[mcp_servers.routerly]',
        `url = "${endpoint}"`,
        'bearer_token_env_var = "ROUTERLY_MCP_TOKEN"',
      ].join('\n');
    }
    case 'opencode': {
      return JSON.stringify(
        {
          $schema: 'https://opencode.ai/config.json',
          mcp: {
            routerly: {
              type: 'remote',
              url: endpoint,
              enabled: true,
              headers: { Authorization: `Bearer ${mcpToken}` },
            },
          },
        },
        null,
        2
      );
    }
    case 'openclaw': {
      // OpenClaw defaults to the sse transport, which Routerly does not serve;
      // --header takes KEY=VALUE.
      return `openclaw mcp add routerly \\\n  --url ${endpoint} \\\n  --transport streamable-http \\\n  --header "Authorization=Bearer ${mcpToken}"`;
    }
    case 'cursor': {
      // ~/.cursor/mcp.json (or .cursor/mcp.json in a project). A `url` entry is
      // remote by definition, so Cursor's format carries no transport field.
      return JSON.stringify(
        {
          mcpServers: {
            routerly: { url: endpoint, headers: { Authorization: `Bearer ${mcpToken}` } },
          },
        },
        null,
        2
      );
    }
    case 'cline': {
      // Cline falls back to the legacy sse transport when `type` is missing,
      // so the streamableHttp value is written out.
      return JSON.stringify(
        {
          mcpServers: {
            routerly: {
              type: 'streamableHttp',
              url: endpoint,
              headers: { Authorization: `Bearer ${mcpToken}` },
              disabled: false,
              autoApprove: [],
            },
          },
        },
        null,
        2
      );
    }
    case 'zed': {
      // Zed calls MCP servers context servers, in the same settings.json the
      // LLM provider lives in. Without an Authorization header it would start
      // its own OAuth flow, which Routerly's MCP surface does not serve.
      return JSON.stringify(
        {
          context_servers: {
            routerly: { url: endpoint, headers: { Authorization: `Bearer ${mcpToken}` } },
          },
        },
        null,
        2
      );
    }
    default: {
      return '';
    }
  }
}

/**
 * The local (stdio) variants: every MCP client spawning `routerly mcp serve`
 * on this machine, token via the environment. The exact formats are the ones
 * already in docs/guides/mcp-clients.md, matrix fixed in ROUT-1285's plan.
 */
function buildMcpStdioSnippet(meta: ClientMeta, mcpToken: string): string {
  switch (meta.id) {
    case 'claude-code': {
      return `claude mcp add --transport stdio routerly --env ROUTERLY_MCP_TOKEN=${mcpToken} -- routerly mcp serve`;
    }
    case 'claude-desktop': {
      return JSON.stringify(
        {
          mcpServers: {
            routerly: { command: 'routerly', args: ['mcp', 'serve'], env: { ROUTERLY_MCP_TOKEN: mcpToken } },
          },
        },
        null,
        2
      );
    }
    case 'codex': {
      return `codex mcp add routerly --env ROUTERLY_MCP_TOKEN=${mcpToken} -- routerly mcp serve`;
    }
    case 'chatgpt-desktop': {
      // Same TOML as Codex, but the app has no shell to export variables in,
      // so the token goes in the entry's env table.
      return [
        '[mcp_servers.routerly]',
        'command = "routerly"',
        'args = ["mcp", "serve"]',
        '',
        '[mcp_servers.routerly.env]',
        `ROUTERLY_MCP_TOKEN = "${mcpToken}"`,
      ].join('\n');
    }
    case 'opencode': {
      return JSON.stringify(
        {
          $schema: 'https://opencode.ai/config.json',
          mcp: {
            routerly: {
              type: 'local',
              command: ['routerly', 'mcp', 'serve'],
              enabled: true,
              environment: { ROUTERLY_MCP_TOKEN: mcpToken },
            },
          },
        },
        null,
        2
      );
    }
    case 'openclaw': {
      return `openclaw mcp add routerly --command routerly --arg mcp --arg serve --env ROUTERLY_MCP_TOKEN=${mcpToken}`;
    }
    case 'cursor': {
      return JSON.stringify(
        {
          mcpServers: {
            routerly: { command: 'routerly', args: ['mcp', 'serve'], env: { ROUTERLY_MCP_TOKEN: mcpToken } },
          },
        },
        null,
        2
      );
    }
    case 'cline': {
      return JSON.stringify(
        {
          mcpServers: {
            routerly: {
              type: 'stdio',
              command: 'routerly',
              args: ['mcp', 'serve'],
              env: { ROUTERLY_MCP_TOKEN: mcpToken },
              disabled: false,
              autoApprove: [],
            },
          },
        },
        null,
        2
      );
    }
    case 'zed': {
      return JSON.stringify(
        {
          context_servers: {
            routerly: { command: { path: 'routerly', args: ['mcp', 'serve'], env: { ROUTERLY_MCP_TOKEN: mcpToken } } },
          },
        },
        null,
        2
      );
    }
    default: {
      return '';
    }
  }
}
