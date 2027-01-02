import { Command } from 'commander';
import chalk from 'chalk';
import Table from 'cli-table3';
import { api, ApiError } from '../api.js';
import { SPEND_GROUP_METRICS, formatBudgetUsd } from '@routerly/shared';
import { describeLimit, parseLimit, PERIODS } from './_limits.js';
import { fmtSubscription, unknownCostSuffix } from '../lib/fmt.js';
import type { Limit, RouterConfig, SpendGroupBreakdownRow, SpendGroupConfig, SpendGroupDashboard, SpendGroupDashboardLimit, SpendGroupUsage, UsageAggregateFigures } from '@routerly/shared';

type GroupView = SpendGroupConfig & { usage: SpendGroupUsage[] };

interface GroupBody {
  name?: string;
  description?: string;
  parentId?: string | null;
  routerIds?: string[];
  limits?: Limit[];
}

interface Opts {
  name?: string;
  description?: string;
  parent?: string;
  clearParent?: boolean;
  router?: string[];
  clearRouters?: boolean;
  limit?: Limit[];
  clearLimits?: boolean;
  json?: boolean;
}

export function fail(message: string): never {
  console.error(chalk.red(message));
  process.exit(1);
}

export function handleError(err: unknown): never {
  if (err instanceof ApiError) fail(`Error: ${err.message}`);
  return fail(String(err));
}

export const parseGroupLimit = (spec: string, previous: Limit[] = []): Limit[] => parseLimit(spec, previous, SPEND_GROUP_METRICS);

export const collect = (value: string, previous: string[] = []) => [...previous, value];

/** Cost is money, same formatter as the dashboard; other metrics are plain counts. */
export function fmtUsed(metric: string, n: number): string {
  return metric === 'cost' ? formatBudgetUsd(n) : String(n);
}

async function fetchGroups(): Promise<GroupView[]> {
  return api<GroupView[]>('GET', '/api/spend-groups');
}

/** Accepts the id or the name, like `experiments --variant` does for routers. */
export function findGroup(groups: GroupView[], ref: string): GroupView {
  return groups.find(g => g.id === ref || g.name === ref) ?? fail(`Spend group "${ref}" not found. Run \`routerly spend-groups list\` to see them.`);
}

const PACE = { on_track: 'on track', over_pace: 'over pace', reached: 'limit reached' } as const;
const NO_PACE = {
  rolling_window: 'rolling window: it never resets',
  no_active_session: 'no active session',
  too_little_data: 'too little data to estimate it',
  not_measured: 'the group does not measure this limit',
} as const;

const when = (iso: string) => new Date(iso).toLocaleString();
const percent = (f: number | null) => (f == null ? '-' : `${(f * 100).toFixed(1)}%`);
/** A cost: `n/a` when unknown, `<amount> (+N n/a)` when successful calls with no known price are left out (RLY-775). */
const fmtCost = (f: UsageAggregateFigures) =>
  fmtSubscription(f.cost, f, { short: true, render: n => (n == null ? 'n/a' : formatBudgetUsd(n)) }) + unknownCostSuffix(f.cost, f.unknownCostCalls);
/** Tokens of the calls that reported a count; `-` when none did. */
const fmtTokens = (f: UsageAggregateFigures) =>
  f.calls > 0 && f.unknownTokenCalls >= f.calls ? '-' : String(f.inputTokens + f.outputTokens);

/** `limits` is the group's configuration, where the labels come from, as in `list` and `show`. */
function printLimit(g: SpendGroupDashboard, l: SpendGroupDashboardLimit, limits: Limit[]): void {
  const amount = (n: number) => fmtUsed(l.metric, l.metric === 'cost' ? n : Math.round(n));
  console.log(chalk.bold(`\nLimit ${l.index}: ${describeLimit(limits[l.index]!)}`));
  console.log(`  ${fmtUsed(l.metric, l.current)} used, ${fmtUsed(l.metric, l.remaining)} left (${percent(l.usedFraction)} used)${l.resetsAt ? `, resets ${when(l.resetsAt)}` : ''}`);
  const p = l.pace;
  if (p.status === 'unknown') console.log(`  pace: not available, ${p.reason ? NO_PACE[p.reason] : 'unknown'}`);
  else {
    console.log(`  pace: ${PACE[p.status]}`);
    if (p.projected != null) console.log(`  projection (estimate): ${amount(p.projected)} at the end of the window`);
    if (p.exhaustsAt) console.log(`  runs out (estimate): ${when(p.exhaustsAt)}`);
  }
  const others = g.limits.filter(o => o.index !== l.index);
  if (others.length) {
    console.log(chalk.gray('\nOther limits:'));
    for (const o of others) console.log(chalk.gray(`  ${describeLimit(limits[o.index]!)} (--limit ${o.index})`));
  }
}

function printBreakdown(title: string, rows: SpendGroupBreakdownRow[], nameOf: (r: SpendGroupBreakdownRow) => string): void {
  if (rows.length === 0) return;
  const table = new Table({ head: [title, 'Calls', 'Tokens', 'Cost', 'Share'].map(h => chalk.cyan(h)) });
  for (const r of [...rows].sort((a, b) => (b.share ?? -1) - (a.share ?? -1))) {
    table.push([nameOf(r) + (r.deleted ? ' (deleted)' : ''), String(r.calls), fmtTokens(r), fmtCost(r), percent(r.share)]);
  }
  console.log(table.toString());
}

function printDashboard(g: SpendGroupDashboard, limits: Limit[]): void {
  console.log(chalk.gray('group:  ') + g.group.path.join(' > '));
  if (g.window) console.log(chalk.gray('window: ') + `${when(g.window.since)} - ${when(g.window.until)}`);
  const selected = g.limits.find(l => l.index === g.selectedLimit);
  if (selected) printLimit(g, selected, limits);
  else console.log(chalk.gray('limits: none, the group does not block anything'));
  if (g.scoped) console.log(chalk.yellow('\nBreakdowns and totals count only the routers you can see.'));
  if (!g.window) { console.log('\nNothing is counting in this window.'); return; }
  const t = g.totals;
  if (t.calls === 0) { console.log('\nNo calls in this window.'); return; }
  console.log(`\nTotals: ${t.calls} calls, ${fmtTokens(t)} tokens, cost ${fmtCost(t)}`);
  if (t.unpricedCalls > 0) console.log(chalk.gray(`Not in the cost, for lack of a price: ${t.unpricedCalls} of ${t.calls} calls.`));
  if (t.unknownTokenCalls > 0) console.log(chalk.gray(`Not in the tokens, for lack of a count: ${t.unknownTokenCalls} of ${t.calls} calls.`));
  const name = (r: SpendGroupBreakdownRow) => r.label ?? r.key ?? '-';
  const b = g.breakdown;
  printBreakdown('Router', b.byRouter, name);
  printBreakdown('Model', b.byModel, name);
  if (b.byToken) printBreakdown('Token', b.byToken, r => (r.key == null ? '(no token)' : name(r)));
  else if (b.byTokenRequires) console.log(chalk.gray(`Per-token rows need the ${b.byTokenRequires} permission.`));
  printBreakdown('Sub-group', b.byGroup, r => (r.direct ? '(own routers)' : name(r)));
}

async function buildBody(opts: Opts): Promise<GroupBody> {
  const body: GroupBody = {};
  if (opts.name !== undefined) body.name = opts.name;
  if (opts.description !== undefined) body.description = opts.description;
  if (opts.parent !== undefined && opts.clearParent) fail('Error: --parent and --clear-parent cannot be used together.');
  if (opts.router?.length && opts.clearRouters) fail('Error: --router and --clear-routers cannot be used together.');
  if (opts.limit?.length && opts.clearLimits) fail('Error: --limit and --clear-limits cannot be used together.');
  if (opts.parent !== undefined) body.parentId = findGroup(await fetchGroups(), opts.parent).id;
  if (opts.clearParent) body.parentId = null;
  if (opts.router?.length) {
    const routers = await api<RouterConfig[]>('GET', '/api/routers');
    body.routerIds = opts.router.map(ref => (routers.find(r => r.id === ref || r.name === ref) ?? fail(`Router "${ref}" not found. Run \`routerly router list\` to see available routers.`)).id);
  }
  if (opts.clearRouters) body.routerIds = [];
  if (opts.limit?.length) body.limits = opts.limit;
  if (opts.clearLimits) body.limits = [];
  return body;
}

function addFields(c: Command): Command {
  return c
    .option('--description <text>', 'What the group covers')
    .option('--parent <group>', 'Parent group (id or name): its ceiling also applies to this group')
    .option('--router <router>', 'Router (id or name) that belongs to the group. Repeat for each; replaces the current list', collect)
    .option('--limit <spec>', 'A group limit: <metric>:period:<period>:<value> or <metric>:rolling:<amount>:<unit>:<value>. Repeat for each; replaces the current limits', parseGroupLimit)
    .option('--json', 'Output raw JSON');
}

const HELP = `
What it is for:
  A spend group gathers the routers of a team, a project or an API key under one shared ceiling.
  Typical flow: create a group, assign routers (--router), set limits (--limit), then watch the spend with: routerly spend-groups show <group> (trend: dashboard <group>)
Limits:
  A group limit caps the whole spend (all models) of its routers and of its child groups.
  Metrics: ${SPEND_GROUP_METRICS.join(', ')}. Periods: ${PERIODS.join(', ')}.
  When a limit is reached, every router of the group and of its child groups is refused until the window resets.
`;

export function makeSpendGroupsCommand(): Command {
  const cmd = new Command('spend-groups').description('Spend groups: one ceiling shared by several routers (organization > team)');

  cmd.command('list')
    .description('List spend groups with their usage')
    .option('--json', 'Output raw JSON')
    .action(async (opts: { json?: boolean }) => {
      try {
        const groups = await fetchGroups();
        if (opts.json) { console.log(JSON.stringify(groups, null, 2)); return; }
        if (groups.length === 0) { console.log(chalk.yellow('No spend groups found. Create the first one: routerly spend-groups create --name <name> --router <router> --limit cost:period:monthly:500')); return; }
        const table = new Table({ head: ['ID', 'Name', 'Parent', 'Routers', 'Limits (used)'].map(h => chalk.cyan(h)) });
        for (const g of groups) {
          table.push([
            g.id, g.name, groups.find(p => p.id === g.parentId)?.name ?? chalk.gray('-'), String(g.routerIds.length),
            g.usage.map((u, i) => `${describeLimit(g.limits[i]!)}: ${fmtUsed(u.metric, u.current)}`).join('\n') || chalk.gray('none'),
          ]);
        }
        console.log(table.toString());
      } catch (err) { handleError(err); }
    });

  cmd.command('show <group>')
    .description('Show one spend group with its routers and current usage')
    .option('--json', 'Output raw JSON')
    .action(async (ref: string, opts: { json?: boolean }) => {
      try {
        const groups = await fetchGroups();
        const g = findGroup(groups, ref);
        if (opts.json) { console.log(JSON.stringify(g, null, 2)); return; }
        const routers = await api<RouterConfig[]>('GET', '/api/routers');
        console.log(chalk.gray('id:          ') + g.id);
        console.log(chalk.gray('name:        ') + g.name);
        if (g.description) console.log(chalk.gray('description: ') + g.description);
        console.log(chalk.gray('parent:      ') + (groups.find(p => p.id === g.parentId)?.name ?? '-'));
        console.log(chalk.gray('children:    ') + (groups.filter(c => c.parentId === g.id).map(c => c.name).join(', ') || '-'));
        console.log(chalk.bold('\nRouters:'));
        for (const id of g.routerIds) console.log('  ' + (routers.find(r => r.id === id)?.name ?? chalk.red(`${id} (deleted)`)));
        if (g.routerIds.length === 0) console.log(chalk.gray('  (none)'));
        console.log(chalk.bold('\nLimits:'));
        if (g.limits.length === 0) console.log(chalk.gray('  (none: the group does not block anything)'));
        g.limits.forEach((l, i) => {
          const u = g.usage[i]!;
          console.log(`  ${describeLimit(l)}: ${fmtUsed(u.metric, u.current)} used, ${fmtUsed(u.metric, u.remaining)} left${u.resetsAt ? `, resets ${new Date(u.resetsAt).toLocaleString()}` : ''}`);
        });
      } catch (err) { handleError(err); }
    });

  cmd.command('dashboard <group>')
    .description('Trend of one spend group: pace of a limit and spend by router, model, token and sub-group (needs spend-groups:read; per-token rows need report:read)')
    .option('--limit <n>', 'Index of the group limit to look at, 0 = the first (default). Not a limit specification')
    .option('--json', 'Output raw JSON, the daily or hourly series included')
    .action(async (ref: string, opts: { limit?: string; json?: boolean }) => {
      try {
        const g = findGroup(await fetchGroups(), ref);
        const query = opts.limit === undefined ? '' : `?limit=${encodeURIComponent(opts.limit)}`;
        const data = await api<SpendGroupDashboard>('GET', `/api/spend-groups/${encodeURIComponent(g.id)}/dashboard${query}`);
        if (opts.json) { console.log(JSON.stringify(data, null, 2)); return; }
        printDashboard(data, g.limits);
      } catch (err) { handleError(err); }
    });

  addFields(cmd.command('create').description('Create a spend group').requiredOption('--name <name>', 'Name of the group'))
    .addHelpText('after', `${HELP}
Examples:
  routerly spend-groups create --name acme --limit cost:period:monthly:500
  routerly spend-groups create --name team-a --parent acme --router api-a --router api-b --limit calls:period:daily:10000
`)
    .action(async (opts: Opts) => {
      try {
        const created = await api<SpendGroupConfig>('POST', '/api/spend-groups', await buildBody(opts));
        if (opts.json) { console.log(JSON.stringify(created, null, 2)); return; }
        console.log(chalk.green(`✓ Spend group "${created.name}" created (${created.id})`));
      } catch (err) { handleError(err); }
    });

  addFields(cmd.command('update <group>').description('Change a spend group. Only the flags you give are changed')
    .option('--name <name>', 'New name')
    .option('--clear-parent', 'Make it a top-level group')
    .option('--clear-routers', 'Remove all routers')
    .option('--clear-limits', 'Remove all limits (the group stops blocking)'))
    .addHelpText('after', `${HELP}
Examples:
  routerly spend-groups update team-a --limit cost:period:monthly:200
  routerly spend-groups update team-a --clear-parent
`)
    .action(async (ref: string, opts: Opts) => {
      try {
        const g = findGroup(await fetchGroups(), ref);
        const body = await buildBody(opts);
        if (Object.keys(body).length === 0) fail('Error: nothing to change. Give at least one flag.');
        const updated = await api<SpendGroupConfig>('PATCH', `/api/spend-groups/${encodeURIComponent(g.id)}`, body);
        if (opts.json) { console.log(JSON.stringify(updated, null, 2)); return; }
        console.log(chalk.green(`✓ Spend group "${updated.name}" updated`));
      } catch (err) { handleError(err); }
    });

  cmd.command('delete <group>')
    .description('Delete a spend group. Its child groups move up to its parent; its routers are no longer capped by it')
    .action(async (ref: string) => {
      try {
        const g = findGroup(await fetchGroups(), ref);
        await api<void>('DELETE', `/api/spend-groups/${encodeURIComponent(g.id)}`);
        console.log(chalk.green(`✓ Spend group "${g.name}" deleted`));
      } catch (err) { handleError(err); }
    });

  return cmd;
}
