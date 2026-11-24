import { Command } from 'commander';
import chalk from 'chalk';
import Table from 'cli-table3';
import { api, ApiError } from '../api.js';
import { SPEND_GROUP_METRICS } from '@routerly/shared';
import type { Limit, LimitMetric, LimitPeriod, RollingUnit, RouterConfig, SpendGroupConfig, SpendGroupUsage } from '@routerly/shared';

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

const PERIODS: LimitPeriod[] = ['hourly', 'daily', 'weekly', 'monthly', 'yearly'];
const UNITS: RollingUnit[] = ['second', 'minute', 'hour', 'day', 'week', 'month'];

function fail(message: string): never {
  console.error(chalk.red(message));
  process.exit(1);
}

function handleError(err: unknown): never {
  if (err instanceof ApiError) fail(`Error: ${err.message}`);
  return fail(String(err));
}

/** `<metric>:period:<period>:<value>` or `<metric>:rolling:<amount>:<unit>:<value>`. */
export function parseGroupLimit(spec: string, previous: Limit[] = []): Limit[] {
  const [metric, type, ...rest] = spec.split(':');
  const bad = (why: string) => fail(`Invalid --limit "${spec}": ${why}. Expected <metric>:period:<period>:<value> or <metric>:rolling:<amount>:<unit>:<value>.`);
  if (!SPEND_GROUP_METRICS.includes(metric as never)) bad(`metric must be one of ${SPEND_GROUP_METRICS.join(', ')}`);
  const num = (v: string | undefined) => { const n = Number(v); return v !== undefined && v !== '' && Number.isFinite(n) && n > 0 ? n : bad('numbers must be greater than 0'); };
  if (type === 'period') {
    const [period, value] = rest;
    if (!PERIODS.includes(period as LimitPeriod)) bad(`period must be one of ${PERIODS.join(', ')}`);
    return [...previous, { metric: metric as LimitMetric, windowType: 'period', period: period as LimitPeriod, value: num(value) }];
  }
  if (type === 'rolling') {
    const [amount, unit, value] = rest;
    if (!UNITS.includes(unit as RollingUnit)) bad(`unit must be one of ${UNITS.join(', ')}`);
    return [...previous, { metric: metric as LimitMetric, windowType: 'rolling', rollingAmount: num(amount), rollingUnit: unit as RollingUnit, value: num(value) }];
  }
  return bad('window must be "period" or "rolling"');
}

const collect = (value: string, previous: string[] = []) => [...previous, value];

export function describeLimit(l: Limit): string {
  const v = l.metric === 'cost' ? `$${l.value}` : `${l.value} ${l.metric.replace('_', ' ')}`;
  return l.windowType === 'rolling' ? `${v} / rolling ${l.rollingAmount} ${l.rollingUnit}` : `${v} / ${l.period}`;
}

/** Cost is money, never the raw float of the usage log; other metrics are plain counts. */
export function fmtUsed(metric: string, n: number): string {
  return metric === 'cost' ? `$${n.toFixed(4).replace(/(\.\d\d)0{1,2}$/, '$1')}` : String(n);
}

async function fetchGroups(): Promise<GroupView[]> {
  return api<GroupView[]>('GET', '/api/spend-groups');
}

/** Accepts the id or the name, like `experiments --variant` does for routers. */
function findGroup(groups: GroupView[], ref: string): GroupView {
  return groups.find(g => g.id === ref || g.name === ref) ?? fail(`Spend group "${ref}" not found. Run \`routerly spend-groups list\` to see them.`);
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
  Typical flow: create a group, assign routers (--router), set limits (--limit), then watch the spend with: routerly spend-groups show <group>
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
