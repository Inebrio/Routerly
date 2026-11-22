import { Command } from 'commander';
import chalk from 'chalk';
import Table from 'cli-table3';
import { api, ApiError } from '../api.js';
import type { McpServerView, Limit } from '@routerly/shared';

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

function parseHeaders(specs: string[] = []): Record<string, string> {
  return Object.fromEntries(specs.map((s) => {
    const eq = s.indexOf('=');
    if (eq < 1) fail(`Invalid --header "${s.split('=')[0]}". Expected Name=value.`);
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

function describe(s: McpServerView): void {
  console.log(`${chalk.bold(s.label)} (${s.id}) ${s.enabled ? chalk.green('enabled') : chalk.yellow('disabled')}`);
  console.log(`URL:      ${s.url}${s.allowPrivateNetwork ? chalk.gray(' (private network allowed)') : ''}`);
  console.log(`Headers:  ${s.headerNames.length ? s.headerNames.join(', ') + chalk.gray(' (values hidden)') : '-'}`);
  console.log(`Limits:   ${s.limits?.length ? s.limits.map((l) => `${l.value} calls/${l.period ?? l.windowType}`).join(', ') : 'none'}`);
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
        const table = new Table({ head: ['ID', 'Label', 'URL', 'State', 'Tools on'] });
        for (const s of servers) {
          table.push([s.id, s.label, s.url, s.enabled ? 'enabled' : 'disabled', Object.values(s.tools).filter((t) => t.enabled).length]);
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

  limitOptions(cmd.command('add <id>').description('Add an upstream MCP server (Streamable HTTP). Its tools stay off until enabled.')
    .requiredOption('--url <url>', 'Upstream MCP endpoint (http or https)')
    .option('--label <label>', 'Display name (default: the id)')
    .option('--header <Name=value>', 'Header sent to the upstream, e.g. Authorization=Bearer ... (repeatable; stored encrypted)', collect)
    .option('--allow-private-network', 'Allow a loopback/private/LAN upstream (off by default)')
    .option('--timeout-ms <ms>', 'Per-call timeout')
    .option('--json', 'Output raw JSON')
    .addHelpText('after', '\nExamples:\n  routerly mcp-server add files --url https://mcp.example.com/mcp --header "Authorization=Bearer abc"\n  routerly mcp-server discover files\n  routerly mcp-server tool enable files read_file'))
    .action(async (id: string, o: LimitOpts & { url: string; label?: string; header?: string[]; allowPrivateNetwork?: boolean; timeoutMs?: string; json?: boolean }) => {
      try {
        const limits = limitsFrom(o);
        const s = await api<McpServerView>('POST', '/api/mcp-servers', {
          id, label: o.label ?? id, url: o.url, headers: parseHeaders(o.header),
          ...(o.allowPrivateNetwork ? { allowPrivateNetwork: true } : {}),
          ...(o.timeoutMs ? { timeoutMs: Number(o.timeoutMs) } : {}),
          ...(limits ? { limits } : {}),
        });
        if (o.json) return void console.log(JSON.stringify(s, null, 2));
        console.log(chalk.green(`MCP server "${s.id}" added. Run "routerly mcp-server discover ${s.id}" to list its tools.`));
      } catch (err) { handleError(err); }
    });

  limitOptions(cmd.command('update <id>').description('Change an MCP server. Headers not mentioned keep their value.')
    .option('--label <label>').option('--url <url>')
    .option('--enable', 'Turn the server on').option('--disable', 'Turn the server off (its tools disappear from clients)')
    .option('--header <Name=value>', 'Set or replace a header (repeatable)', collect)
    .option('--remove-header <Name>', 'Remove a header (repeatable)', collect)
    .option('--allow-private-network', 'Allow a private upstream').option('--no-private-network', 'Forbid a private upstream')
    .option('--no-limit', 'Remove the calls limit')
    .option('--json', 'Output raw JSON'))
    .action(async (id: string, o: LimitOpts & { label?: string; url?: string; enable?: boolean; disable?: boolean; header?: string[]; removeHeader?: string[]; allowPrivateNetwork?: boolean; privateNetwork?: boolean; limit?: boolean; json?: boolean }) => {
      try {
        const limits = limitsFrom({ ...o, noLimit: o.limit === false });
        const body: Record<string, unknown> = {
          ...(o.label ? { label: o.label } : {}), ...(o.url ? { url: o.url } : {}),
          ...(o.enable ? { enabled: true } : {}), ...(o.disable ? { enabled: false } : {}),
          ...(o.allowPrivateNetwork ? { allowPrivateNetwork: true } : {}), ...(o.privateNetwork === false ? { allowPrivateNetwork: false } : {}),
          ...(limits ? { limits } : {}),
        };
        if (o.header?.length || o.removeHeader?.length) {
          const current = await api<McpServerView>('GET', `/api/mcp-servers/${encodeURIComponent(id)}`);
          const keep = Object.fromEntries(current.headerNames.filter((n) => !o.removeHeader?.includes(n)).map((n) => [n, null]));
          body['headers'] = { ...keep, ...parseHeaders(o.header) };
        }
        if (!Object.keys(body).length) fail('Nothing to change. Pass at least one option.');
        const s = await api<McpServerView>('PUT', `/api/mcp-servers/${encodeURIComponent(id)}`, body);
        if (o.json) return void console.log(JSON.stringify(s, null, 2));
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
    await api('PUT', `/api/mcp-servers/${encodeURIComponent(id)}`, { tools: { ...current.tools, [name]: { enabled, scope } } });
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

  return cmd;
}
