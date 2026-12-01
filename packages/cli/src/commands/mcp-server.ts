import { Command } from 'commander';
import chalk from 'chalk';
import Table from 'cli-table3';
import { ask } from '../prompt.js';
import { api, ApiError } from '../api.js';
import type { McpServerView, McpCatalogEntry } from '@routerly/shared';

// `routerly mcp-server`: upstream MCP servers reached through the gateway (not the
// client-facing `routerly mcp` tokens). Tools are off until enabled.

function fail(message: string): never {
  console.error(chalk.red(message));
  process.exit(1);
}

function handleError(err: unknown): never {
  return fail(err instanceof ApiError ? `Error: ${err.message}` : String(err));
}

/** `Name=value` (repeatable). */
function collect(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

function parseHeaders(specs: string[] = [], flag = '--header'): Record<string, string> {
  return Object.fromEntries(specs.map((s) => {
    const eq = s.indexOf('=');
    if (eq < 1) fail(`Invalid ${flag} "${s.split('=')[0]}". Expected Name=value.`);
    return [s.slice(0, eq), s.slice(eq + 1)];
  }));
}

// Same words as the dashboard.
const OAUTH_STATUS = { not_connected: 'Not connected', connected: 'Connected', reauth_required: 'Needs authorization again' } as const;

interface OAuthFlags { oauth?: boolean; oauthClientId?: string; oauthClientSecretStdin?: boolean; oauthScope?: string }
const oauthOptions = (c: Command) => c
  .option('--oauth', 'Sign in to the server with OAuth (then run: routerly mcp-server oauth connect <id>)')
  .option('--oauth-client-id <id>', 'OAuth client ID, only for servers without dynamic client registration')
  .option('--oauth-client-secret-stdin', 'Read the OAuth client secret from standard input')
  .option('--oauth-scope <scope>', 'Scopes to ask for (default: what the server advertises)');

async function readStdin(): Promise<string> {
  let out = '';
  for await (const chunk of process.stdin) out += chunk;
  return out.trim();
}

/** The `auth` field of the API body, or undefined when no OAuth flag was given. A stored secret is kept (null). */
async function authBody(o: OAuthFlags, current?: McpServerView['auth']): Promise<Record<string, unknown> | null | undefined> {
  const touched = o.oauthClientId !== undefined || o.oauthClientSecretStdin || o.oauthScope !== undefined;
  if (o.oauth === false) return touched ? fail('--no-oauth cannot be combined with the other --oauth options.') : null;
  if (!o.oauth && !touched) return undefined;
  const clientId = o.oauthClientId ?? current?.clientId;
  const scope = o.oauthScope ?? current?.scope;
  return {
    type: 'oauth', ...(clientId ? { clientId } : {}), ...(scope ? { scope } : {}),
    ...(o.oauthClientSecretStdin ? { clientSecret: await readStdin() } : current?.hasClientSecret ? { clientSecret: null } : {}),
  };
}

function describeOAuth(s: McpServerView): void {
  const o = s.oauth;
  if (!o) return;
  console.log(`OAuth:    ${o.status === 'connected' ? chalk.green(OAUTH_STATUS[o.status]) : chalk.yellow(OAUTH_STATUS[o.status])}`);
  if (o.connectedBy) console.log(chalk.gray(`          authorized by ${o.connectedBy} on ${new Date(o.connectedAt!).toLocaleString()}${o.expiresAt ? `, token expires ${new Date(o.expiresAt).toLocaleString()}` : ''}; every gateway client acts with this account`));
  if (o.status !== 'connected') console.log(chalk.yellow(`          Run: routerly mcp-server oauth connect ${s.id}`));
}

const STDIO_RISK = 'Warning: a local server is a program that runs on the Routerly machine with the user of the service. It can read and change whatever that user can.';
const addressOf = (s: McpServerView) => (s.stdio ? [s.stdio.command, ...s.stdio.args].join(' ') : s.url ?? '');

function describe(s: McpServerView): void {
  console.log(`${chalk.bold(s.label)} (${s.id}) ${s.enabled ? chalk.green('enabled') : chalk.yellow('disabled')}`);
  const names = (list: string[]) => (list.length ? list.join(', ') + chalk.gray(' (values hidden)') : '-');
  if (s.stdio) {
    console.log(`Command:  ${addressOf(s)}`);
    console.log(`Env:      ${names(s.stdio.envNames)}`);
    console.log(chalk.yellow(STDIO_RISK));
  } else {
    console.log(`URL:      ${s.url}${s.catalogId ? chalk.gray(` (from catalog: ${s.catalogId})`) : ''}`);
    console.log(`Headers:  ${names(s.headerNames)}`);
  }
  describeOAuth(s);
  if (!s.discovered) {
    console.log(chalk.yellow(`No tools discovered yet. Run: routerly mcp-server discover ${s.id}`));
    return;
  }
  const table = new Table({ head: ['Tool', 'State', 'Description'] });
  for (const t of s.discovered.tools) {
    const c = s.tools[t.name];
    table.push([t.name, c?.enabled ? chalk.green(`on (${c.scope})`) : chalk.gray('off'), (t.description ?? '').slice(0, 60)]);
  }
  for (const name of Object.keys(s.tools)) {
    if (!s.discovered.tools.some((t) => t.name === name)) table.push([name, chalk.red('missing upstream'), '']);
  }
  console.log(table.toString());
}

export function makeMcpServerCommand(): Command {
  const cmd = new Command('mcp-server').description('Manage the upstream MCP servers reached through the gateway');

  cmd.command('list').description('List MCP servers').option('--json', 'Output raw JSON')
    .action(async (opts: { json?: boolean }) => {
      try {
        const servers = await api<McpServerView[]>('GET', '/api/mcp-servers');
        if (opts.json) return void console.log(JSON.stringify(servers, null, 2));
        if (!servers.length) return void console.log(chalk.yellow('No MCP servers configured.'));
        const table = new Table({ head: ['ID', 'Label', 'Transport', 'Address', 'State', 'Tools on', 'OAuth'] });
        for (const s of servers) {
          table.push([s.id, s.label, s.transport ?? 'http', addressOf(s), s.enabled ? 'enabled' : 'disabled', Object.values(s.tools).filter((t) => t.enabled).length, s.oauth ? OAUTH_STATUS[s.oauth.status] : '-']);
        }
        console.log(table.toString());
      } catch (err) { handleError(err); }
    });

  cmd.command('show <id>').description('Show one MCP server and its tools').option('--json', 'Output raw JSON')
    .action(async (id: string, opts: { json?: boolean }) => {
      try {
        const s = await api<McpServerView>('GET', `/api/mcp-servers/${encodeURIComponent(id)}`);
        if (opts.json) return void console.log(JSON.stringify(s, null, 2));
        describe(s);
      } catch (err) { handleError(err); }
    });

  const add = cmd.command('add <id>').description('Add an upstream MCP server (Streamable HTTP, or a local command over stdio). Its tools stay off until enabled.')
    .option('--url <url>', 'Upstream MCP endpoint (http or https); optional with --from-catalog')
    .option('--from-catalog <entry>', 'Start from a catalog entry (URL, headers to fill, suggested tools); see: routerly mcp-server catalog list')
    .option('--label <label>', 'Display name (default: the id)')
    .option('--header <Name=value>', 'Header sent to the upstream, e.g. Authorization=Bearer ... (repeatable; stored encrypted)', collect)
    .option('--stdio <command>', 'Local server: program to run on the Routerly machine (e.g. npx, node, /usr/bin/uvx); excludes --url')
    .option('--arg <value>', 'Local server: one argument of the command (repeatable, in order)', collect)
    .option('--env <NAME=value>', 'Local server: environment variable (repeatable; stored encrypted)', collect)
    .option('--timeout-ms <ms>', 'Per-call timeout')
    .option('--json', 'Output raw JSON')
    .addHelpText('after', '\nEvery upstream address is allowed (LAN, localhost, link-local); only http and https URLs.\nExamples:\n  routerly mcp-server add files --url https://mcp.example.com/mcp --header "Authorization=Bearer abc"\n  routerly mcp-server add wiki --from-catalog deepwiki\n  routerly mcp-server discover files\n  routerly mcp-server tool enable files read_file\n  routerly mcp-server add demo --stdio npx --arg -y --arg @modelcontextprotocol/server-everything --env API_TOKEN=abc')
    .action(async (id: string, o: OAuthFlags & { url?: string; fromCatalog?: string; label?: string; header?: string[]; stdio?: string; arg?: string[]; env?: string[]; timeoutMs?: string; json?: boolean }) => {
      try {
        if (o.stdio && (o.url || o.fromCatalog || o.header || o.oauth || o.oauthClientId || o.oauthClientSecretStdin || o.oauthScope)) fail('--stdio cannot be used with --url, --header, --oauth or --from-catalog.');
        if (!o.stdio && (o.arg || o.env)) fail('--arg and --env apply to a local server: pass --stdio <command>.');
        const entry = o.fromCatalog ? (await api<McpCatalogEntry[]>('GET', '/api/mcp-catalog')).find((e) => e.id === o.fromCatalog) : undefined;
        if (o.fromCatalog && !entry) fail(`Catalog entry "${o.fromCatalog}" not found. Run: routerly mcp-server catalog list`);
        const url = o.url ?? entry?.url;
        if (!url && !o.stdio) fail('Pass --url, --from-catalog <entry> or --stdio <command>.');
        const headers = parseHeaders(o.header);
        const missing = entry?.headers.filter((h) => h.required && !(h.name in headers)).map((h) => h.name) ?? [];
        if (missing.length) fail(`This catalog entry needs: ${missing.map((n) => `--header "${n}=<value>"`).join(' ')}`);
        const auth = await authBody(entry?.auth === 'oauth' ? { ...o, oauth: o.oauth ?? true } : o);
        const s = await api<McpServerView>('POST', '/api/mcp-servers', {
          id, label: o.label ?? entry?.name ?? id,
          ...(o.stdio ? { transport: 'stdio', stdio: { command: o.stdio, args: o.arg ?? [], env: parseHeaders(o.env, '--env') } } : { url, headers }),
          ...(auth ? { auth } : {}),
          ...(entry ? { catalogId: entry.id } : {}),
          ...(o.timeoutMs ? { timeoutMs: Number(o.timeoutMs) } : {}),
        });
        if (entry && Object.keys(entry.tools).length) {
          console.log(chalk.gray(`Suggested tools for ${entry.name}: ${Object.entries(entry.tools).map(([n, sc]) => `${n} (${sc})`).join(', ')}. Run discover, then "tool enable".`));
        }
        if (o.json) return void console.log(JSON.stringify(s, null, 2));
        if (o.stdio) console.log(chalk.yellow(STDIO_RISK));
        const next = s.auth ? `routerly mcp-server oauth connect ${s.id}" to authorize it, then "routerly mcp-server discover ${s.id}` : `routerly mcp-server discover ${s.id}`;
        console.log(chalk.green(`MCP server "${s.id}" added. Run "${next}" to list its tools.`));
      } catch (err) { handleError(err); }
    });

  oauthOptions(add);
  // `add` has no --no-oauth: OAuth is off unless asked.

  const update = cmd.command('update <id>').description('Change an MCP server. Headers not mentioned keep their value.')
    .option('--label <label>').option('--url <url>')
    .option('--enable', 'Turn the server on').option('--disable', 'Turn the server off (its tools disappear from clients)')
    .option('--header <Name=value>', 'Set or replace a header (repeatable)', collect)
    .option('--remove-header <Name>', 'Remove a header (repeatable)', collect)
    .option('--stdio <command>', 'Local server: change the program to run (then run discover again)')
    .option('--arg <value>', 'Local server: replace all arguments with these (repeatable, in order)', collect)
    .option('--clear-args', 'Local server: run the command with no argument')
    .option('--env <NAME=value>', 'Local server: set or replace an environment variable (repeatable)', collect)
    .option('--remove-env <NAME>', 'Local server: remove an environment variable (repeatable)', collect)
    .option('--json', 'Output raw JSON')
    .action(async (id: string, o: OAuthFlags & { label?: string; url?: string; enable?: boolean; disable?: boolean; header?: string[]; removeHeader?: string[]; stdio?: string; arg?: string[]; clearArgs?: boolean; env?: string[]; removeEnv?: string[]; json?: boolean }) => {
      try {
        const body: Record<string, unknown> = {
          ...(o.label ? { label: o.label } : {}), ...(o.url ? { url: o.url } : {}),
          ...(o.enable ? { enabled: true } : {}), ...(o.disable ? { enabled: false } : {}),
        };
        const wantsAuth = o.oauth !== undefined || o.oauthClientId !== undefined || o.oauthClientSecretStdin || o.oauthScope !== undefined;
        const headerChange = !!(o.header?.length || o.removeHeader?.length);
        const current = headerChange || wantsAuth ? await api<McpServerView>('GET', `/api/mcp-servers/${encodeURIComponent(id)}`) : undefined;
        const auth = await authBody(o, current?.auth);
        if (auth !== undefined) body['auth'] = auth;
        if (current && headerChange) {
          const keep = Object.fromEntries(current.headerNames.filter((n) => !o.removeHeader?.includes(n)).map((n) => [n, null]));
          body['headers'] = { ...keep, ...parseHeaders(o.header) };
        }
        const command = {
          ...(o.stdio ? { command: o.stdio } : {}),
          ...(o.clearArgs ? { args: [] } : o.arg ? { args: o.arg } : {}),
        };
        let env: Record<string, string | null> | undefined;
        if (o.env || o.removeEnv) {
          const current = await api<McpServerView>('GET', `/api/mcp-servers/${encodeURIComponent(id)}`);
          const keep = Object.fromEntries((current.stdio?.envNames ?? []).filter((n) => !o.removeEnv?.includes(n)).map((n) => [n, null]));
          env = { ...keep, ...parseHeaders(o.env, '--env') };
        }
        if (env || Object.keys(command).length) body['stdio'] = { ...command, ...(env ? { env } : {}) };
        if (!Object.keys(body).length) fail('Nothing to change. Pass at least one option.');
        const s = await api<McpServerView>('PUT', `/api/mcp-servers/${encodeURIComponent(id)}`, body);
        if (o.json) return void console.log(JSON.stringify(s, null, 2));
        if (Object.keys(command).length) console.log(chalk.yellow(`Command changed: run "routerly mcp-server discover ${s.id}" again.`));
        console.log(chalk.green(`MCP server "${s.id}" updated.`));
        // A change of URL or client ID drops the authorization: never silently.
        if (s.oauth && s.oauth.status !== 'connected') console.log(chalk.yellow(`The server is not authorized. Run: routerly mcp-server oauth connect ${s.id}`));
      } catch (err) { handleError(err); }
    });

  oauthOptions(update).option('--no-oauth', 'Turn OAuth off and forget the authorization');

  const oauth = cmd.command('oauth').description('Authorize an MCP server that uses OAuth');
  oauth.command('connect <id>').description('Print the authorization address and wait until it is approved in a browser (10 minutes)')
    .option('--no-wait', 'Print the address and exit')
    .action(async (id: string, o: { wait: boolean }) => {
      try {
        const path = `/api/mcp-servers/${encodeURIComponent(id)}`;
        const before = (await api<McpServerView>('GET', path)).oauth?.connectedAt;
        const r = await api<{ authorizationUrl: string; redirectUri: string; publicUrlWarning?: boolean }>('POST', `${path}/oauth/start`);
        console.log(`Open this address in a browser and approve:\n\n  ${r.authorizationUrl}\n`);
        if (r.publicUrlWarning) console.log(chalk.yellow(`The browser will be sent back to ${r.redirectUri}: it only works from the server itself. Set the public URL of Routerly.`));
        if (!o.wait) return;
        console.log(chalk.gray('Waiting for the approval...'));
        for (let i = 0; i < 300; i++) {
          await new Promise((done) => setTimeout(done, 2000));
          const s = await api<McpServerView>('GET', path);
          if (s.oauth?.status === 'connected' && s.oauth.connectedAt !== before) {
            return void console.log(chalk.green(`MCP server "${id}" is authorized (${s.oauth.connectedBy}).`));
          }
        }
        fail('Not approved within 10 minutes: run the command again.');
      } catch (err) { handleError(err); }
    });
  oauth.command('status <id>').description('Show whether the server is authorized').option('--json', 'Output raw JSON')
    .action(async (id: string, o: { json?: boolean }) => {
      try {
        const s = await api<McpServerView>('GET', `/api/mcp-servers/${encodeURIComponent(id)}`);
        if (o.json) return void console.log(JSON.stringify(s.oauth ?? null, null, 2));
        if (!s.oauth) return void console.log(chalk.yellow(`OAuth is off for "${id}".`));
        describeOAuth(s);
      } catch (err) { handleError(err); }
    });
  oauth.command('disconnect <id>').description('Forget the authorization and revoke it at the provider')
    .option('--yes', 'Confirm without asking')
    .action(async (id: string, o: { yes?: boolean }) => {
      try {
        if (!o.yes) {
          const { ok } = await ask([{ type: 'confirm', name: 'ok', message: `Disconnect "${id}"? Gateway clients can no longer call its tools.`, default: false }]) as { ok: boolean };
          if (!ok) return void console.log('Cancelled.');
        }
        const r = await api<{ removed: boolean; remoteRevoked: boolean }>('DELETE', `/api/mcp-servers/${encodeURIComponent(id)}/oauth`);
        if (!r.removed) return void console.log(chalk.yellow(`MCP server "${id}" had no authorization: nothing to disconnect.`));
        console.log(chalk.green(`MCP server "${id}" is no longer authorized.`));
        if (!r.remoteRevoked) console.log(chalk.yellow('The provider did not confirm the revocation: remove Routerly from your account there too.'));
      } catch (err) { handleError(err); }
    });

  cmd.command('remove <id>').description('Remove an MCP server').action(async (id: string) => {
    try {
      await api('DELETE', `/api/mcp-servers/${encodeURIComponent(id)}`);
      console.log(chalk.green(`MCP server "${id}" removed.`));
    } catch (err) { handleError(err); }
  });

  cmd.command('discover <id>').description('Ask the upstream which tools it offers (they stay off until enabled)')
    .action(async (id: string) => {
      try {
        describe(await api<McpServerView>('POST', `/api/mcp-servers/${encodeURIComponent(id)}/discover`));
      } catch (err) { handleError(err); }
    });

  const tool = cmd.command('tool').description('Choose which upstream tools clients may use');
  const setTool = async (id: string, name: string, enabled: boolean, scope: 'read' | 'write') => {
    const current = await api<McpServerView>('GET', `/api/mcp-servers/${encodeURIComponent(id)}`);
    if (enabled && !current.discovered?.tools.some((t) => t.name === name)) {
      fail(`Tool "${name}" was not discovered on "${id}". Run: routerly mcp-server discover ${id}`);
    }
    await api('PUT', `/api/mcp-servers/${encodeURIComponent(id)}`, { tools: { ...current.tools, [name]: { ...current.tools[name], enabled, scope } } });
    console.log(chalk.green(`Tool ${id}__${name} ${enabled ? `enabled (${scope})` : 'disabled'}.`));
  };
  tool.command('enable <id> <tool>').description('Offer a tool to clients with the mcpgw:use permission')
    .option('--write', 'Mark the tool as changing external systems (audited)')
    .action(async (id: string, name: string, o: { write?: boolean }) => {
      try { await setTool(id, name, true, o.write ? 'write' : 'read'); } catch (err) { handleError(err); }
    });
  tool.command('disable <id> <tool>').description('Stop offering a tool')
    .action(async (id: string, name: string) => {
      try {
        const current = await api<McpServerView>('GET', `/api/mcp-servers/${encodeURIComponent(id)}`);
        await setTool(id, name, false, current.tools[name]?.scope ?? 'read');
      } catch (err) { handleError(err); }
    });

  cmd.command('test <id>').description('Check the connection and list the tools, without saving anything')
    .action(async (id: string) => {
      try {
        const r = await api<{ ok: boolean; tools: string[] }>('POST', `/api/mcp-servers/${encodeURIComponent(id)}/test`);
        console.log(chalk.green(`Connection to "${id}" works. Tools: ${r.tools.join(', ') || '-'}`));
      } catch (err) { handleError(err); }
    });

  const catalog = cmd.command('catalog').description('Known MCP servers you can map onto one or more servers');
  catalog.command('list').description('List the catalog').option('--json', 'Output raw JSON')
    .action(async (o: { json?: boolean }) => {
      try {
        const entries = await api<McpCatalogEntry[]>('GET', '/api/mcp-catalog');
        if (o.json) return void console.log(JSON.stringify(entries, null, 2));
        const table = new Table({ head: ['ID', 'Name', 'URL', 'Header', 'Verified'] });
        for (const e of entries) table.push([e.id, e.name, e.url, e.headers.map((h) => `${h.name}${h.required ? '*' : ''}`).join(', ') || '-', e.verified.at]);
        console.log(table.toString());
      } catch (err) { handleError(err); }
    });
  catalog.command('show <entry>').description('Show one catalog entry with the instructions for its headers').option('--json', 'Output raw JSON')
    .action(async (entry: string, o: { json?: boolean }) => {
      try {
        const e = (await api<McpCatalogEntry[]>('GET', '/api/mcp-catalog')).find((x) => x.id === entry);
        if (!e) fail(`Catalog entry "${entry}" not found.`);
        if (o.json) return void console.log(JSON.stringify(e, null, 2));
        console.log(`${chalk.bold(e.name)} (${e.id})\n${e.description.en}\nURL: ${e.url}`);
        if (e.auth === 'oauth') console.log('Sign-in: OAuth');
        for (const h of e.headers) console.log(`Header ${h.name}${h.required ? ' (required)' : ' (optional)'}: ${h.howToGet.en}`);
        console.log(`Suggested tools: ${Object.entries(e.tools).map(([n, sc]) => `${n} (${sc})`).join(', ')}`);
        console.log(`Verified ${e.verified.at}: ${e.verified.how}`);
      } catch (err) { handleError(err); }
    });
  catalog.command('verify [entry]').description('Reach every catalog entry (or one) with the same code the gateway uses')
    .action(async (entry?: string) => {
      try {
        const res = await api<Array<{ id: string; ok: boolean; at: string; toolsSeen?: string[]; error?: string }>>('POST', '/api/mcp-catalog/verify', entry ? { id: entry } : {});
        for (const r of res) console.log(r.ok ? chalk.green(`ok    ${r.id}  ${r.toolsSeen?.length ? `tools: ${r.toolsSeen.join(', ')}` : 'sign-in discovered (tools are listed after authorization)'}`) : chalk.red(`FAIL  ${r.id}  ${r.error}`));
        if (res.some((r) => !r.ok)) process.exit(1);
      } catch (err) { handleError(err); }
    });

  return cmd;
}
