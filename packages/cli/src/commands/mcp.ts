import { Command } from 'commander';
import chalk from 'chalk';
import Table from 'cli-table3';
import { createRequire } from 'node:module';
import { api, ApiError } from '../api.js';
import { getCurrentAccount, requireAccount } from '../store.js';
import { CLIENT_REGISTRY, buildMcpSnippet, mcpAddressReach, type McpTransport } from '@routerly/shared';
import type { AccessToken, McpToolAccessKind } from '@routerly/shared';
import { makeTokenCommand } from './token.js';

/** A stored MCP token as the API returns it: everything but the hash. */
type McpTokenRow = Omit<AccessToken, 'tokenHash'>;

// Row shape returned by GET /api/me/mcp-tools: the tools the caller's own permissions
// open, or, with ?tokenId, exactly the ones one MCP token of theirs exposes.
interface ToolRow {
  name: string;
  description: string;
  scope: 'read' | 'write';
  sourceModule: string;
  permission: string;
  access: McpToolAccessKind;
}

interface RpcResult {
  content?: Array<{ type: string; text: string }>;
  isError?: boolean;
}

interface RpcResponse {
  result?: RpcResult;
  // JSON-RPC protocol error is an object; the /mcp transport's HTTP auth errors
  // (401) send `error` as a string plus a top-level `message`.
  error?: { code?: number; message?: string } | string;
  message?: string;
}

/** Name of the personal MCP token the CLI mints for its own use. */
const CLI_TOKEN_NAME = 'routerly-cli';

/**
 * Resolves the MCP token to authenticate with: an explicit flag, the env var an
 * MCP client would already have set, or the CLI's own token.
 *
 * Personal tokens are stored hashed, so the CLI cannot read its own token back:
 * it revokes and re-mints it on every run that needs one. Pass --token (or set
 * ROUTERLY_MCP_TOKEN) to keep a long-lived token of your own instead.
 */
async function acquireMcpToken(explicit?: string): Promise<string> {
  if (explicit) return explicit;
  const fromEnv = process.env['ROUTERLY_MCP_TOKEN'];
  if (fromEnv) return fromEnv;

  const existing = await api<McpTokenRow[]>('GET', '/api/me/access-tokens');
  const prior = existing.find(t => t.name === CLI_TOKEN_NAME);
  if (prior) await api<void>('DELETE', `/api/me/access-tokens/${encodeURIComponent(prior.id)}`);
  const created = await api<McpTokenRow & { token: string }>('POST', '/api/me/access-tokens', { name: CLI_TOKEN_NAME, audience: 'mcp' });
  return created.token;
}

/** The id of one of the caller's MCP tokens, given its id or its name. */
async function mcpTokenId(idOrName: string): Promise<string> {
  const tokens = (await api<McpTokenRow[]>('GET', '/api/me/access-tokens')).filter(t => t.audience === 'mcp');
  const found = tokens.find(t => t.id === idOrName) ?? tokens.find(t => t.name === idOrName);
  if (!found) throw new Error(`MCP token "${idOrName}" not found. List yours with: routerly token list --for mcp`);
  return found.id;
}

/** Reports an error the way every other command does, then exits non-zero. */
function fail(err: unknown): never {
  if (err instanceof ApiError) console.error(chalk.red(`Error: ${err.message}`));
  else console.error(chalk.red(String(err)));
  process.exit(1);
}

export function makeMcpCommand(): Command {
  const cmd = new Command('mcp').description('Inspect and exercise the MCP (Model Context Protocol) surface');

  // ── mcp tools ──────────────────────────────────────────────────────────────
  cmd.command('tools')
    .description('List the MCP tools your permissions expose, or those of one of your MCP tokens')
    .option('--token-id <id|name>', 'List exactly what this MCP token of yours can use')
    .option('--json', 'Output raw JSON')
    .addHelpText('after', `
The last column says which of your MCP tokens can use a tool: "any", or "scoped only" for
tools that change configuration and need a token whose scope names the permission.

Examples:
  routerly mcp tools
  routerly mcp tools --token-id laptop
  routerly mcp tools --json
`)
    .action(async (opts: { tokenId?: string; json?: boolean }) => {
      try {
        const query = opts.tokenId === undefined ? '' : `?tokenId=${encodeURIComponent(await mcpTokenId(opts.tokenId))}`;
        const tools = await api<ToolRow[]>('GET', `/api/me/mcp-tools${query}`);
        if (opts.json) {
          console.log(JSON.stringify(tools, null, 2));
          return;
        }
        if (tools.length === 0) {
          console.log(chalk.yellow(`No MCP tool is available to ${opts.tokenId === undefined ? 'your role' : 'this token'}.`));
          return;
        }
        const table = new Table({
          head: ['Name', 'Scope', 'Module', 'Permission', 'Tokens'].map(h => chalk.cyan(h)),
        });
        for (const t of tools) {
          table.push([t.name, t.scope, t.sourceModule, t.permission, t.access === 'scoped-token' ? 'scoped only' : 'any']);
        }
        console.log(table.toString());
      } catch (err) {
        fail(err);
      }
    });

  // ── mcp test <tool> ──────────────────────────────────────────────────────────
  cmd.command('test <tool>')
    .description('Invoke an MCP tool over the live /mcp transport')
    .option('--input <json>', 'Tool arguments as a JSON object', '{}')
    .option('--token <token>', 'Use an explicit MCP token instead of the CLI one')
    .option('--json', 'Output raw JSON')
    .addHelpText('after', `
The token the CLI creates for itself has no scope, so it can only read. To call a tool that
changes configuration pass --token (or set ROUTERLY_MCP_TOKEN) with a scoped token:
  routerly token create agent --for mcp --scope token:write

Examples:
  routerly mcp test list_models
  routerly mcp test get_model --input '{"modelId":"gpt-4o"}'
  routerly mcp test list_models --token sk-rt-mcp-...
`)
    .action(async (tool: string, opts: { input?: string; token?: string; json?: boolean }) => {
      try {
        // Validate --input BEFORE any network call or token minting.
        let args: unknown;
        try {
          args = JSON.parse(opts.input ?? '{}');
        } catch {
          console.error(chalk.red('Error: --input must be valid JSON.'));
          process.exit(1);
        }

        const account = await requireAccount();
        const token = await acquireMcpToken(opts.token);

        const res = await fetch(`${account.serverUrl.replace(/\/$/, '')}/mcp`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json',
            'Accept': 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: tool, arguments: args },
          }),
        });

        const body = (await res.json()) as RpcResponse;

        // HTTP-level failure (e.g. 401 on an expired token): `error` is a string
        // and the actionable text is the top-level `message`. JSON-RPC protocol
        // error: `error` is an object carrying its own `message`. Surface either.
        const rpcErrorMessage =
          typeof body.error === 'object' && body.error ? body.error.message : undefined;
        if (!res.ok || body.error) {
          const msg = body.message ?? rpcErrorMessage ?? `MCP request failed (HTTP ${res.status})`;
          console.error(chalk.red(`Error: ${msg}`));
          process.exit(1);
        }
        if (body.result?.isError) {
          const text = body.result.content?.map(c => c.text).join('\n') ?? 'tool returned an error';
          console.error(chalk.red(`Error: ${text}`));
          process.exit(1);
        }

        if (opts.json) {
          console.log(JSON.stringify(body.result, null, 2));
          return;
        }
        console.log(body.result?.content?.map(c => c.text).join('\n') ?? '');
      } catch (err) {
        fail(err);
      }
    });

  // ── mcp serve ────────────────────────────────────────────────────────────────
  cmd.command('serve')
    .description('Run the MCP server over stdio for local clients (e.g. Claude Desktop)')
    .option('--token <token>', 'Use an explicit MCP token instead of the CLI one')
    .addHelpText('after', `
The token the CLI creates for itself has no scope, so the session can only read. For tools that
change configuration pass --token (or set ROUTERLY_MCP_TOKEN) with a scoped token:
  routerly token create agent --for mcp --scope token:write

Examples:
  routerly mcp serve
  routerly mcp serve --token sk-rt-mcp-...
`)
    .action(async (opts: { token?: string }) => {
      try {
        // No CLI login is needed when the token comes from --token or the env:
        // a desktop client spawns this command with ROUTERLY_MCP_TOKEN set and
        // never logs the CLI in. Minting one still requires an account.
        const token = await acquireMcpToken(opts.token);

        // Resolve the built service entry the same way a published dependency resolves.
        const require = createRequire(import.meta.url);
        const serviceEntry = require.resolve('@routerly/service');

        // Diagnostics to stderr only, before the child attaches. stdout is the protocol stream.
        console.error(chalk.gray('Starting MCP stdio server...'));

        const { spawn } = await import('node:child_process');
        await new Promise<void>((resolve, reject) => {
          const child = spawn('node', [serviceEntry], {
            stdio: 'inherit',
            env: { ...process.env, ROUTERLY_MCP_STDIO: '1', ROUTERLY_MCP_TOKEN: token },
          });
          child.on('error', reject);
          child.on('exit', code => {
            // Propagate the child's exit code so a failed start (e.g. a revoked
            // token, thrown in the service's stdio bootstrap) is not reported as success.
            if (code && code !== 0) process.exitCode = code;
            resolve();
          });
        });
      } catch (err) {
        fail(err);
      }
    });

  // ── mcp connect [client] ─────────────────────────────────────────────────────
  // Prints the paste-ready configuration snippet for one client. It NEVER
  // creates or reads tokens (ROUT-1285): without --token the snippet carries
  // the placeholder, and the operator fills it with a token of their own.
  cmd.command('connect [client]')
    .description('Print the configuration snippet that connects a client to the Routerly MCP server')
    .option('--transport <transport>', 'http (over the network) or stdio (on the Routerly machine)', 'http')
    .option('--token <token>', 'Personal MCP token to embed (a placeholder is shown if omitted)')
    .addHelpText('after', `
The http address comes from the service (Public URL); if none is set the CLI falls back to the
address it is logged in on. Create a token with: routerly token create <name> --for mcp

Examples:
  routerly mcp connect
  routerly mcp connect claude-code
  routerly mcp connect claude-desktop --transport stdio
`)
    .action(async (client: string | undefined, opts: { transport: string; token?: string }) => {
      if (opts.transport !== 'http' && opts.transport !== 'stdio') {
        console.error(chalk.red(`Invalid --transport "${opts.transport}". Use http or stdio.`));
        process.exit(1);
      }
      const transport = opts.transport as McpTransport;
      const mcpClients = CLIENT_REGISTRY.filter(c => c.modes.includes('mcp'));
      if (!client) {
        console.log('MCP clients:');
        for (const c of mcpClients) console.log(`  ${c.id.padEnd(16)} ${c.label}`);
        console.log(chalk.gray('\nUsage: routerly mcp connect <client> [--transport http|stdio] [--token <token>]'));
        return;
      }
      const meta = mcpClients.find(c => c.id === client);
      if (!meta) {
        const known = CLIENT_REGISTRY.find(c => c.id === client);
        console.error(chalk.red(`"${client}" is not an MCP client${known ? ` (it is one for ${known.modes.join('/')}, not for MCP)` : ''}.`));
        console.error(`Supported MCP clients: ${mcpClients.map(c => c.id).join(', ')}`);
        process.exit(1);
      }
      const token = opts.token ?? 'sk-rt-mcp-<IL_TUO_TOKEN>';
      let baseUrl = '';
      if (transport === 'http') {
        try {
          const res = await api<{ clients: { baseUrl: string }[] }>('GET', '/api/clients');
          baseUrl = (res.clients[0]?.baseUrl ?? '').replace(/\/$/, '');
        } catch (err) {
          if (err instanceof ApiError && err.status === 401) {
            console.error(chalk.red('Not signed in, or the session expired. Run: routerly auth login'));
            process.exit(1);
          }
          if (err instanceof ApiError) fail(err);
          const account = await getCurrentAccount().catch(() => null);
          console.error(chalk.red(`Routerly non raggiungibile a ${account?.serverUrl ?? 'localhost'}.`));
          process.exit(1);
        }
        if (!baseUrl) {
          const account = await getCurrentAccount().catch(() => null);
          baseUrl = (account?.serverUrl ?? '').replace(/\/$/, '');
        }
        if (!baseUrl) {
          console.error(chalk.red('No Routerly address found. Set the public URL in `Settings > Gateway`, or sign in with: routerly auth login --url <url>'));
          process.exit(1);
        }
        try {
          const reach = mcpAddressReach(baseUrl);
          if (reach === 'loopback') console.log(chalk.yellow('Attenzione: questo indirizzo funziona solo su questa macchina; imposta il public URL in `Settings > Gateway`.'));
          else if (reach === 'private') console.log(chalk.yellow('Attenzione: questo indirizzo non è raggiungibile da altre macchine; i connettori remoti di claude.ai richiedono un indirizzo pubblico o un tunnel.'));
          else if (reach === 'insecure') console.log(chalk.yellow('Attenzione: la connessione usa http in chiaro; il token viaggia senza cifratura. Considera un public URL https.'));
        } catch {
          // An address the service stored that is not a valid http(s) URL: the
          // snippet still prints; the classification cannot warn.
        }
      }
      console.log(buildMcpSnippet(meta, baseUrl, token, transport));
      if (transport === 'stdio') console.log(chalk.yellow('Nota: la configurazione stdio funziona solo sulla macchina dove gira Routerly.'));
      if (meta.id === 'claude-desktop') console.log(chalk.gray('Se l\'app non trova il comando, sostituisci "command" con il percorso assoluto (which npx / which routerly; su Windows where npx.cmd).'));
      if (!opts.token) console.log(chalk.gray('Sostituisci il segnaposto con un tuo token: routerly token create <name> --for mcp'));
      console.log(chalk.gray('Guida completa per ogni client: docs/guides/mcp-clients.md'));
    });

  cmd.addCommand(makeTokenCommand(true));

  return cmd;
}
