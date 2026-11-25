import { Command } from 'commander';
import chalk from 'chalk';
import Table from 'cli-table3';
import { api, ApiError } from '../api.js';
import type { McpServerView, Limit, McpCatalogEntry, McpStdioCommands, McpStdioCommandView, McpStdioWarning } from '@routerly/shared';

// `routerly mcp-server`: upstream MCP servers reached through the gateway (not the
// client-facing `routerly mcp` tokens). Tools are off until enabled.

const PERIODS = ['hourly', 'daily', 'weekly', 'monthly', 'yearly'] as const;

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

interface LimitOpts { limitCalls?: string; limitPeriod?: string; noLimit?: boolean }

/** `--limit-calls N --limit-period daily` becomes one `calls` limit; `--no-limit` clears. Undefined = leave as is. */
function limitsFrom(o: LimitOpts): Limit[] | undefined {
  if (o.noLimit) return [];
  if (o.limitCalls === undefined) return undefined;
  const value = Number(o.limitCalls);
  if (!Number.isFinite(value) || value <= 0) fail('--limit-calls must be a number greater than 0.');
  const period = (o.limitPeriod ?? 'daily') as (typeof PERIODS)[number];
  if (!PERIODS.includes(period)) fail(`--limit-period must be one of: ${PERIODS.join(', ')}.`);
  return [{ metric: 'calls', windowType: 'period', period, value }];
}

const STDIO_RISK = 'Warning: a local server is a program that runs on the Routerly machine with the user of the service. It can read and change whatever that user can.';
const WARNING_TEXT: Record<McpStdioWarning, string> = {
  exposes_routerly_home: 'reaches the Routerly data folder (configuration and secrets)',
  dangerous_env: 'the command file lists environment names that are always refused',
};
const commandLine = (c: McpStdioCommandView) => [c.command, ...c.args].join(' ');
/** How a server is reached, in one line. */
const address = (s: McpServerView) => (s.stdio
  ? `local: ${s.stdio.commandId}${s.stdio.commandMissing ? ' (command missing)' : ''}${s.stdio.command?.warnings.includes('exposes_routerly_home') ? ' (exposes Routerly data)' : ''}`
  : s.url ?? '');

function describeTarget(s: McpServerView): void {
  if (!s.stdio) {
    console.log(`URL:      ${s.url}${s.catalogId ? chalk.gray(` (from catalog: ${s.catalogId})`) : ''}`);
    console.log(`Headers:  ${s.headerNames.length ? s.headerNames.join(', ') + chalk.gray(' (values hidden)') : '-'}`);
    return;
  }
  console.log(`Command:  ${s.stdio.commandId}${s.stdio.command ? chalk.gray(` (${commandLine(s.stdio.command)})`) : ''}`);
  console.log(`Env:      ${s.stdio.envNames.length ? s.stdio.envNames.join(', ') + chalk.gray(' (values hidden)') : '-'}`);
  if (s.stdio.commandMissing) console.log(chalk.red(`The command "${s.stdio.commandId}" is no longer in the list of allowed commands: calls are blocked.`));
  for (const w of s.stdio.command?.warnings ?? []) console.log(chalk.yellow(`Note: ${WARNING_TEXT[w]}.`));
  console.log(chalk.yellow(STDIO_RISK));
}

function describe(s: McpServerView): void {
  console.log(`${chalk.bold(s.label)} (${s.id}) ${s.enabled ? chalk.green('enabled') : chalk.yellow('disabled')}`);
  describeTarget(s);
  console.log(`Security: ${s.securityProfileId ?? 'no profile'}`);
  console.log(`Limits:   ${s.limits?.length ? s.limits.map((l) => `${l.value} calls/${l.period ?? l.windowType}`).join(', ') : 'none'}`);
  if (!s.discovered) {
    console.log(chalk.yellow(`No tools discovered yet. Run: routerly mcp-server discover ${s.id}`));
    return;
  }
  const table = new Table({ head: ['Tool', 'State', 'Security profile', 'Description'] });
  for (const t of s.discovered.tools) {
    const c = s.tools[t.name];
    table.push([t.name, c?.enabled ? chalk.green(`on (${c.scope})`) : chalk.gray('off'), c?.securityProfileId ?? chalk.gray('inherit'), (t.description ?? '').slice(0, 60)]);
  }
  for (const name of Object.keys(s.tools)) {
    if (!s.discovered.tools.some((t) => t.name === name)) table.push([name, chalk.red('missing upstream'), '', '']);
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
        const table = new Table({ head: ['ID', 'Label', 'Transport', 'Address', 'State', 'Tools on'] });
        for (const s of servers) {
          table.push([s.id, s.label, s.transport ?? 'http', address(s), s.enabled ? 'enabled' : 'disabled', Object.values(s.tools).filter((t) => t.enabled).length]);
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

  const limitOptions = (c: Command) => c
    .option('--limit-calls <n>', 'Maximum successful calls per period')
    .option('--limit-period <period>', `Period of the calls limit (${PERIODS.join('|')}, default daily)`);

  limitOptions(cmd.command('add <id>').description('Add an upstream MCP server (Streamable HTTP, or a local command over stdio). Its tools stay off until enabled.')
    .option('--url <url>', 'Upstream MCP endpoint (http or https); optional with --from-catalog')
    .option('--from-catalog <entry>', 'Start from a catalog entry (URL, headers to fill, suggested tools); see: routerly mcp-server catalog list')
    .option('--security-profile <id>', 'Security profile applied to arguments and results (Profiles > Security)')
    .option('--label <label>', 'Display name (default: the id)')
    .option('--header <Name=value>', 'Header sent to the upstream, e.g. Authorization=Bearer ... (repeatable; stored encrypted)', collect)
    .option('--stdio <command>', 'Local server: id of an allowed command (see: routerly mcp-server stdio-commands); excludes --url')
    .option('--env <NAME=value>', 'Environment variable of a local server, only names the command allows (repeatable; stored encrypted)', collect)
    .option('--timeout-ms <ms>', 'Per-call timeout')
    .option('--json', 'Output raw JSON')
    .addHelpText('after', '\nEvery upstream address is allowed (LAN, localhost, link-local); only http and https URLs.\nExamples:\n  routerly mcp-server add files --url https://mcp.example.com/mcp --header "Authorization=Bearer abc"\n  routerly mcp-server add wiki --from-catalog deepwiki\n  routerly mcp-server discover files\n  routerly mcp-server tool enable files read_file\n  routerly mcp-server add repo --stdio git --env GITHUB_TOKEN=...'))
    .action(async (id: string, o: LimitOpts & { url?: string; fromCatalog?: string; securityProfile?: string; label?: string; header?: string[]; stdio?: string; env?: string[]; timeoutMs?: string; json?: boolean }) => {
      try {
        const limits = limitsFrom(o);
        if (o.stdio && (o.url || o.fromCatalog || o.header)) fail('--stdio cannot be used with --url, --header or --from-catalog.');
        if (o.env && !o.stdio) fail('--env applies to a local server: pass --stdio <command>.');
        const entry = o.fromCatalog ? (await api<McpCatalogEntry[]>('GET', '/api/mcp-catalog')).find((e) => e.id === o.fromCatalog) : undefined;
        if (o.fromCatalog && !entry) fail(`Catalog entry "${o.fromCatalog}" not found. Run: routerly mcp-server catalog list`);
        const url = o.url ?? entry?.url;
        if (!url && !o.stdio) fail('Pass --url, --from-catalog <entry> or --stdio <command>.');
        const headers = parseHeaders(o.header);
        const missing = entry?.headers.filter((h) => h.required && !(h.name in headers)).map((h) => h.name) ?? [];
        if (missing.length) fail(`This catalog entry needs: ${missing.map((n) => `--header "${n}=<value>"`).join(' ')}`);
        const s = await api<McpServerView>('POST', '/api/mcp-servers', {
          id, label: o.label ?? entry?.name ?? id,
          ...(o.stdio ? { transport: 'stdio', stdio: { commandId: o.stdio, env: parseHeaders(o.env, '--env') } } : { url, headers }),
          ...(entry ? { catalogId: entry.id } : {}),
          ...(o.securityProfile ? { securityProfileId: o.securityProfile } : {}),
          ...(o.timeoutMs ? { timeoutMs: Number(o.timeoutMs) } : {}),
          ...(limits ?? entry?.limits ? { limits: limits ?? entry?.limits } : {}),
        });
        if (entry && Object.keys(entry.tools).length) {
          console.log(chalk.gray(`Suggested tools for ${entry.name}: ${Object.entries(entry.tools).map(([n, sc]) => `${n} (${sc})`).join(', ')}. Run discover, then "tool enable".`));
        }
        if (o.json) return void console.log(JSON.stringify(s, null, 2));
        if (o.stdio) console.log(chalk.yellow(STDIO_RISK));
        for (const w of s.stdio?.command?.warnings ?? []) console.log(chalk.yellow(`Note: ${WARNING_TEXT[w]}.`));
        console.log(chalk.green(`MCP server "${s.id}" added. Run "routerly mcp-server discover ${s.id}" to list its tools.`));
      } catch (err) { handleError(err); }
    });

  limitOptions(cmd.command('update <id>').description('Change an MCP server. Headers not mentioned keep their value.')
    .option('--label <label>').option('--url <url>')
    .option('--enable', 'Turn the server on').option('--disable', 'Turn the server off (its tools disappear from clients)')
    .option('--header <Name=value>', 'Set or replace a header (repeatable)', collect)
    .option('--remove-header <Name>', 'Remove a header (repeatable)', collect)
    .option('--stdio <command>', 'Local server: run another allowed command (then run discover again)')
    .option('--env <NAME=value>', 'Local server: set or replace an environment variable (repeatable)', collect)
    .option('--remove-env <NAME>', 'Local server: remove an environment variable (repeatable)', collect)
    .option('--security-profile <id>', 'Security profile applied to arguments and results').option('--no-security-profile', 'Remove the security profile')
    .option('--no-limit', 'Remove the calls limit')
    .option('--json', 'Output raw JSON'))
    .action(async (id: string, o: LimitOpts & { label?: string; url?: string; enable?: boolean; disable?: boolean; header?: string[]; removeHeader?: string[]; stdio?: string; env?: string[]; removeEnv?: string[]; securityProfile?: string | false; limit?: boolean; json?: boolean }) => {
      try {
        const limits = limitsFrom({ ...o, noLimit: o.limit === false });
        const body: Record<string, unknown> = {
          ...(o.label ? { label: o.label } : {}), ...(o.url ? { url: o.url } : {}),
          ...(o.enable ? { enabled: true } : {}), ...(o.disable ? { enabled: false } : {}),
          ...(typeof o.securityProfile === 'string' ? { securityProfileId: o.securityProfile } : {}), ...(o.securityProfile === false ? { securityProfileId: null } : {}),
          ...(limits ? { limits } : {}),
        };
        if (o.header?.length || o.removeHeader?.length) {
          const current = await api<McpServerView>('GET', `/api/mcp-servers/${encodeURIComponent(id)}`);
          const keep = Object.fromEntries(current.headerNames.filter((n) => !o.removeHeader?.includes(n)).map((n) => [n, null]));
          body['headers'] = { ...keep, ...parseHeaders(o.header) };
        }
        if (o.stdio || o.env?.length || o.removeEnv?.length) {
          const current = await api<McpServerView>('GET', `/api/mcp-servers/${encodeURIComponent(id)}`);
          const keep = Object.fromEntries((current.stdio?.envNames ?? []).filter((n) => !o.removeEnv?.includes(n)).map((n) => [n, null]));
          body['stdio'] = { ...(o.stdio ? { commandId: o.stdio } : {}), env: { ...keep, ...parseHeaders(o.env, '--env') } };
        }
        if (!Object.keys(body).length) fail('Nothing to change. Pass at least one option.');
        const s = await api<McpServerView>('PUT', `/api/mcp-servers/${encodeURIComponent(id)}`, body);
        if (o.json) return void console.log(JSON.stringify(s, null, 2));
        if (o.stdio) console.log(chalk.yellow(`Command changed: run "routerly mcp-server discover ${s.id}" again.`));
        console.log(chalk.green(`MCP server "${s.id}" updated.`));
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

  tool.command('profile <id> <tool> [profile]').description('Security profile of one tool (replaces the server one); omit the profile to inherit the server\'s')
    .action(async (id: string, name: string, profile?: string) => {
      try {
        const current = await api<McpServerView>('GET', `/api/mcp-servers/${encodeURIComponent(id)}`);
        const cfg = current.tools[name];
        if (!cfg) fail(`Tool "${name}" is not configured on "${id}". Enable it first.`);
        const { securityProfileId: _old, ...rest } = cfg;
        await api('PUT', `/api/mcp-servers/${encodeURIComponent(id)}`, { tools: { ...current.tools, [name]: { ...rest, ...(profile ? { securityProfileId: profile } : {}) } } });
        console.log(chalk.green(profile ? `Tool ${id}__${name} uses security profile ${profile}.` : `Tool ${id}__${name} inherits the server's security profile.`));
      } catch (err) { handleError(err); }
    });

  cmd.command('test <id>').description('Check the connection and list the tools, without saving anything')
    .action(async (id: string) => {
      try {
        const r = await api<{ ok: boolean; tools: string[] }>('POST', `/api/mcp-servers/${encodeURIComponent(id)}/test`);
        console.log(chalk.green(`Connection to "${id}" works. Tools: ${r.tools.join(', ') || '-'}`));
      } catch (err) { handleError(err); }
    });

  cmd.command('stdio-commands').description('Commands a local (stdio) server may run: those of config/mcp-stdio-commands.json on the Routerly machine')
    .option('--json', 'Output raw JSON')
    .action(async (o: { json?: boolean }) => {
      try {
        const r = await api<McpStdioCommands>('GET', '/api/mcp-stdio-commands');
        if (o.json) return void console.log(JSON.stringify(r, null, 2));
        if (r.reason === 'unsupported_platform') return void console.log(chalk.yellow('Local (stdio) servers are not available on Windows.'));
        if (!r.available) return void console.log(chalk.yellow('No command is allowed. Whoever administers the machine adds them to config/mcp-stdio-commands.json (see the MCP Gateway guide).'));
        const table = new Table({ head: ['ID', 'Label', 'Command', 'Environment', 'Warnings'] });
        for (const c of r.commands) table.push([c.id, c.label, commandLine(c), c.env.join(', ') || '-', c.warnings.map((w) => WARNING_TEXT[w]).join('; ') || '-']);
        console.log(table.toString());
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
        for (const h of e.headers) console.log(`Header ${h.name}${h.required ? ' (required)' : ' (optional)'}: ${h.howToGet.en}`);
        console.log(`Suggested tools: ${Object.entries(e.tools).map(([n, sc]) => `${n} (${sc})`).join(', ')}`);
        console.log(`Verified ${e.verified.at}: ${e.verified.how}`);
      } catch (err) { handleError(err); }
    });
  catalog.command('verify [entry]').description('Reach every catalog entry (or one) with the same code the gateway uses')
    .action(async (entry?: string) => {
      try {
        const res = await api<Array<{ id: string; ok: boolean; at: string; toolsSeen?: string[]; error?: string }>>('POST', '/api/mcp-catalog/verify', entry ? { id: entry } : {});
        for (const r of res) console.log(r.ok ? chalk.green(`ok    ${r.id}  tools: ${r.toolsSeen?.join(', ')}`) : chalk.red(`FAIL  ${r.id}  ${r.error}`));
        if (res.some((r) => !r.ok)) process.exit(1);
      } catch (err) { handleError(err); }
    });

  return cmd;
}
