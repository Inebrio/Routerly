import { Command } from 'commander';
import chalk from 'chalk';
import Table from 'cli-table3';
import { api, ApiError } from '../api.js';
import { ask } from '../prompt.js';
import type { McpGatewayView, McpGatewaySecretView, Limit } from '@routerly/shared';

// `routerly mcp-gateway`: named endpoints offered to MCP clients, with their secrets.
// Who may CONFIGURE is decided by roles (mcpgw:*); who may CALL by the access mode.

const PERIODS = ['hourly', 'daily', 'weekly', 'monthly', 'yearly'] as const;
const OPEN_WARNING = 'Open access: anyone who can reach this endpoint can call the exposed tools, without credentials. Calls are recorded as anonymous.';

function fail(message: string): never {
  console.error(chalk.red(message));
  process.exit(1);
}
const handleError = (err: unknown): never => fail(err instanceof ApiError ? `Error: ${err.message}` : String(err));
const enc = encodeURIComponent;

/** `server/tool` or `server` (all tools switched on at the server are resolved by the caller). */
function parseTool(spec: string): { server: string; tool: string } {
  const i = spec.indexOf('/');
  if (i < 1 || i === spec.length - 1) fail(`Invalid "${spec}". Expected <server>/<tool>.`);
  return { server: spec.slice(0, i), tool: spec.slice(i + 1) };
}

function describe(g: McpGatewayView): void {
  console.log(`${chalk.bold(g.label)} (${g.id}) ${g.enabled ? chalk.green('enabled') : chalk.yellow('disabled')}`);
  console.log(`Endpoint: ${g.endpoint}`);
  console.log(`Access:   ${g.access === 'open' ? chalk.red('OPEN (no credentials)') : 'secrets'}`);
  if (g.access === 'open') console.log(chalk.red(OPEN_WARNING));
  const tools = Object.entries(g.exposes);
  console.log(`Exposes:  ${tools.length ? tools.map(([s, t]) => `${s}: ${t.join(', ') || '-'}`).join(' | ') : '-'}`);
  if (g.secrets.length) secretTable(g.secrets);
}

function secretTable(secrets: McpGatewaySecretView[]): void {
  const table = new Table({ head: ['ID', 'Name', 'Value', 'Expires', 'Last used', 'Limit'] });
  for (const s of secrets) {
    const expired = s.expiresAt && new Date(s.expiresAt).getTime() <= Date.now();
    table.push([s.id, s.name, `${s.snippet}…`, s.expiresAt ? (expired ? chalk.red(`expired ${s.expiresAt.slice(0, 10)}`) : s.expiresAt.slice(0, 10)) : '-', s.lastUsedAt?.slice(0, 16) ?? '-',
      s.limits?.length ? s.limits.map((l) => `${l.value}/${l.period ?? l.windowType}`).join(', ') : '-']);
  }
  console.log(table.toString());
}

function callsLimit(calls?: string, period?: string): Limit[] | undefined {
  if (calls === undefined) return undefined;
  const value = Number(calls);
  if (!Number.isFinite(value) || value <= 0) fail('--limit-calls must be a number greater than 0.');
  const p = (period ?? 'daily') as (typeof PERIODS)[number];
  if (!PERIODS.includes(p)) fail(`--limit-period must be one of: ${PERIODS.join(', ')}.`);
  return [{ metric: 'calls', windowType: 'period', period: p, value }];
}

export function makeMcpGatewayCommand(): Command {
  const cmd = new Command('mcp-gateway').description('Manage MCP gateways: named endpoints for MCP clients, with secrets');
  const get = (id: string) => api<McpGatewayView>('GET', `/api/mcp-gateways/${enc(id)}`);

  cmd.command('list').description('List gateways').option('--json', 'Output raw JSON')
    .action(async (o: { json?: boolean }) => {
      try {
        const all = await api<McpGatewayView[]>('GET', '/api/mcp-gateways');
        if (o.json) return void console.log(JSON.stringify(all, null, 2));
        if (!all.length) return void console.log(chalk.yellow('No MCP gateways configured. Create one: routerly mcp-gateway add <id>'));
        const table = new Table({ head: ['ID', 'Label', 'Access', 'State', 'Tools', 'Secrets', 'Endpoint'] });
        for (const g of all) table.push([g.id, g.label, g.access === 'open' ? chalk.red('open') : 'secrets', g.enabled ? 'enabled' : 'disabled', Object.values(g.exposes).flat().length, g.secrets.length, g.endpoint]);
        console.log(table.toString());
      } catch (err) { handleError(err); }
    });

  cmd.command('show <id>').description('Show a gateway, its exposure and its secrets').option('--json', 'Output raw JSON')
    .action(async (id: string, o: { json?: boolean }) => {
      try { const g = await get(id); if (o.json) console.log(JSON.stringify(g, null, 2)); else describe(g); } catch (err) { handleError(err); }
    });

  cmd.command('add <id>').description('Create a gateway (access with secrets; nothing is exposed until you expose it)')
    .option('--label <label>', 'Display name (default: the id)').option('--json', 'Output raw JSON')
    .action(async (id: string, o: { label?: string; json?: boolean }) => {
      try {
        const g = await api<McpGatewayView>('POST', '/api/mcp-gateways', { id, label: o.label ?? id });
        if (o.json) return void console.log(JSON.stringify(g, null, 2));
        console.log(chalk.green(`Gateway "${g.id}" created: ${g.endpoint}\nNext: routerly mcp-gateway expose ${g.id} <server>/<tool>, then routerly mcp-gateway secret add ${g.id} <name>`));
      } catch (err) { handleError(err); }
    });

  cmd.command('edit <id>').description('Change label or state')
    .option('--label <label>').option('--enable', 'Turn the gateway on').option('--disable', 'Turn the gateway off (requests get 404)')
    .action(async (id: string, o: { label?: string; enable?: boolean; disable?: boolean }) => {
      try {
        const body = { ...(o.label ? { label: o.label } : {}), ...(o.enable ? { enabled: true } : {}), ...(o.disable ? { enabled: false } : {}) };
        if (!Object.keys(body).length) fail('Nothing to change. Pass at least one option.');
        await api('PUT', `/api/mcp-gateways/${enc(id)}`, body);
        console.log(chalk.green(`Gateway "${id}" updated.`));
      } catch (err) { handleError(err); }
    });

  cmd.command('remove <id>').description('Delete a gateway and its secrets').action(async (id: string) => {
    try { await api('DELETE', `/api/mcp-gateways/${enc(id)}`); console.log(chalk.green(`Gateway "${id}" removed.`)); } catch (err) { handleError(err); }
  });

  const setExposure = async (id: string, specs: string[], add: boolean) => {
    const g = await get(id);
    const exposes: Record<string, string[]> = structuredClone(g.exposes);
    for (const spec of specs) {
      const { server, tool } = parseTool(spec);
      const cur = new Set(exposes[server] ?? []);
      if (add) cur.add(tool); else cur.delete(tool);
      if (cur.size) exposes[server] = [...cur]; else delete exposes[server];
    }
    await api('PUT', `/api/mcp-gateways/${enc(id)}`, { exposes });
    console.log(chalk.green(`Gateway "${id}" ${add ? 'exposes' : 'stops exposing'} ${specs.join(', ')}.`));
  };
  cmd.command('expose <id> <tools...>').description('Offer tools (<server>/<tool>) through the gateway; they must be switched on at the server')
    .action(async (id: string, tools: string[]) => { try { await setExposure(id, tools, true); } catch (err) { handleError(err); } });
  cmd.command('unexpose <id> <tools...>').description('Stop offering tools through the gateway')
    .action(async (id: string, tools: string[]) => { try { await setExposure(id, tools, false); } catch (err) { handleError(err); } });

  cmd.command('open <id>').description('Switch to OPEN access: no credentials needed. Never the default.')
    .option('--yes', 'Confirm without asking')
    .action(async (id: string, o: { yes?: boolean }) => {
      try {
        console.log(chalk.red(OPEN_WARNING));
        if (!o.yes) {
          const { ok } = await ask([{ type: 'confirm', name: 'ok', message: `Make gateway "${id}" open?`, default: false }]) as { ok: boolean };
          if (!ok) return void console.log('Cancelled.');
        }
        await api('PUT', `/api/mcp-gateways/${enc(id)}`, { access: 'open', confirmOpen: true });
        console.log(chalk.yellow(`Gateway "${id}" is now OPEN.`));
      } catch (err) { handleError(err); }
    });
  cmd.command('close <id>').description('Back to access with secrets')
    .action(async (id: string) => {
      try { await api('PUT', `/api/mcp-gateways/${enc(id)}`, { access: 'secrets' }); console.log(chalk.green(`Gateway "${id}" requires a secret again.`)); } catch (err) { handleError(err); }
    });

  const secret = cmd.command('secret').description('Client credentials of a gateway: shown once, stored as a hash, revocable one by one');
  secret.command('add <id> <name>').description('Create a secret. The value is printed ONCE.')
    .option('--expires <iso-date>', 'Expiry (ISO date, in the future)')
    .option('--tool <server/tool>', 'Limit this secret to a tool (repeatable); default: the whole gateway', (v: string, p: string[] = []) => [...p, v])
    .option('--limit-calls <n>', 'Maximum successful calls per period for this secret').option('--limit-period <period>', `Period (${PERIODS.join('|')}, default daily)`)
    .option('--json', 'Output raw JSON')
    .action(async (id: string, name: string, o: { expires?: string; tool?: string[]; limitCalls?: string; limitPeriod?: string; json?: boolean }) => {
      try {
        const scope: Record<string, string[]> = {};
        for (const spec of o.tool ?? []) { const { server, tool } = parseTool(spec); (scope[server] ??= []).push(tool); }
        const limits = callsLimit(o.limitCalls, o.limitPeriod);
        const r = await api<{ secret: McpGatewaySecretView; value: string }>('POST', `/api/mcp-gateways/${enc(id)}/secrets`, {
          name, ...(o.expires ? { expiresAt: new Date(o.expires).toISOString() } : {}), ...(o.tool?.length ? { scope } : {}), ...(limits ? { limits } : {}),
        });
        if (o.json) return void console.log(JSON.stringify(r, null, 2));
        console.log(chalk.green(`Secret "${r.secret.name}" created (id ${r.secret.id}).`));
        console.log(`Value (shown once, copy it now): ${chalk.bold(r.value)}`);
      } catch (err) { handleError(err); }
    });
  secret.command('list <id>').description('List the secrets of a gateway (never their values)')
    .action(async (id: string) => { try { const g = await get(id); g.secrets.length ? secretTable(g.secrets) : console.log(chalk.yellow('No secrets.')); } catch (err) { handleError(err); } });
  secret.command('edit <id> <secretId>').description('Change name, expiry, scope or limit of a secret')
    .option('--name <name>').option('--expires <iso-date>').option('--no-expiry', 'Remove the expiry')
    .option('--limit-calls <n>').option('--limit-period <period>').option('--no-limit', 'Remove the limit')
    .action(async (id: string, sid: string, o: { name?: string; expires?: string; expiry?: boolean; limitCalls?: string; limitPeriod?: string; limit?: boolean }) => {
      try {
        const limits = o.limit === false ? [] : callsLimit(o.limitCalls, o.limitPeriod);
        const body = { ...(o.name ? { name: o.name } : {}), ...(o.expires ? { expiresAt: new Date(o.expires).toISOString() } : {}), ...(o.expiry === false ? { expiresAt: null } : {}), ...(limits ? { limits } : {}) };
        if (!Object.keys(body).length) fail('Nothing to change. Pass at least one option.');
        await api('PUT', `/api/mcp-gateways/${enc(id)}/secrets/${enc(sid)}`, body);
        console.log(chalk.green('Secret updated.'));
      } catch (err) { handleError(err); }
    });
  secret.command('revoke <id> <secretId>').description('Revoke a secret: the next request with it gets 401')
    .action(async (id: string, sid: string) => {
      try { await api('DELETE', `/api/mcp-gateways/${enc(id)}/secrets/${enc(sid)}`); console.log(chalk.green('Secret revoked.')); } catch (err) { handleError(err); }
    });

  return cmd;
}
