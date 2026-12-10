import { Command } from 'commander';
import chalk from 'chalk';
import Table from 'cli-table3';
import { api } from '../api.js';
import { SPEND_LIMIT_METRICS } from '@routerly/shared';
import type { Limit, SpendLimitConfig, SpendLimitView } from '@routerly/shared';
import { describeLimit, parseLimit, PERIODS } from './_limits.js';
import { fail, findGroup, fmtUsed, handleError } from './spend-groups.js';
import { resolveUserRef } from '../lib/user-ref.js';

interface TargetOpts {
  user?: string;
  model?: string;
  group?: string;
}

interface Opts extends TargetOpts {
  clearUser?: boolean;
  clearModel?: boolean;
  clearGroup?: boolean;
  limit?: Limit[];
  json?: boolean;
}

type Body = {
  userId?: string | null;
  modelId?: string | null;
  spendGroupId?: string | null;
  limits?: Limit[];
};

const parseSpendLimit = (spec: string, previous: Limit[] = []): Limit[] => parseLimit(spec, previous, SPEND_LIMIT_METRICS);

const path = (id: string) => `/api/spend-limits/${encodeURIComponent(id)}`;

/** The API's field names for the target flags; an email and a group name are resolved to their ids. */
async function targets(opts: TargetOpts): Promise<Body> {
  const body: Body = {};
  if (opts.user !== undefined) body.userId = await resolveUserRef(opts.user);
  if (opts.model !== undefined) body.modelId = opts.model;
  if (opts.group !== undefined) body.spendGroupId = findGroup(await api('GET', '/api/spend-groups'), opts.group).id;
  return body;
}

async function buildBody(opts: Opts): Promise<Body> {
  for (const [flag, clear, name] of [[opts.user, opts.clearUser, 'user'], [opts.model, opts.clearModel, 'model'], [opts.group, opts.clearGroup, 'group']]) {
    if (flag !== undefined && clear) fail(`Error: --${name} and --clear-${name} cannot be used together.`);
  }
  return {
    ...await targets(opts),
    ...(opts.clearUser ? { userId: null } : {}),
    ...(opts.clearModel ? { modelId: null } : {}),
    ...(opts.clearGroup ? { spendGroupId: null } : {}),
    ...(opts.limit?.length ? { limits: opts.limit } : {}),
  };
}

const gone = (id: string) => chalk.red(`${id} (deleted)`);
/** A target: its name, its id marked as deleted when the name is missing, or a dash. */
const target = (id: string | undefined, name: string | undefined) => (id ? name ?? gone(id) : chalk.gray('-'));

function targetFlags(c: Command): Command {
  return c
    .option('--user <user>', 'User, by email or id')
    .option('--model <model>', 'Model id')
    .option('--group <group>', 'Spend group, by id or name: counts only the calls of its routers');
}

const limitFlag = (c: Command, help: string) =>
  c.option('--limit <spec>', `<metric>:period:<period>:<value> or <metric>:rolling:<amount>:<unit>:<value>. ${help}`, parseSpendLimit);

const HELP = `
What it is for:
  A spend limit caps a user, a model for a user, or either of them inside a spend group.
  Targets allowed: --user; --user --model; --user --group; --user --group --model; --group --model.
  A model alone is a model limit and a group alone is a group limit (routerly spend-groups).
  Metrics: ${SPEND_LIMIT_METRICS.join(', ')}. Periods: ${PERIODS.join(', ')}.
`;

export function makeSpendLimitsCommand(): Command {
  const cmd = new Command('spend-limits').description('Spend limits: a ceiling on a user, a model for a user, or either inside a spend group');

  targetFlags(cmd.command('list').description('List spend limits with their usage'))
    .option('--all', 'Also show group ceilings and global model limits')
    .option('--json', 'Output raw JSON')
    .addHelpText('after', `
With --all the Origin column says what to edit a row with: "limit" here, "group" with routerly spend-groups, "model" with routerly model.
`)
    .action(async (opts: TargetOpts & { all?: boolean; json?: boolean }) => {
      try {
        const query = new URLSearchParams({ ...(opts.all ? { view: 'all' } : {}), ...await targets(opts) as Record<string, string> }).toString();
        const rows = await api<SpendLimitView[]>('GET', `/api/spend-limits${query ? `?${query}` : ''}`);
        if (opts.json) { console.log(JSON.stringify(rows, null, 2)); return; }
        if (rows.length === 0) { console.log(chalk.yellow('No spend limits found. Add one: routerly spend-limits add --user <email> --limit cost:period:monthly:50')); return; }
        const table = new Table({ head: ['ID', 'Origin', 'User', 'Model', 'Group', 'Limits (used)'].map(h => chalk.cyan(h)) });
        for (const r of rows) {
          table.push([
            r.id, r.orphan ? `${r.origin} ${chalk.red('(orphan)')}` : r.origin,
            target(r.userId, r.userEmail), target(r.modelId, r.modelName), target(r.spendGroupId, r.spendGroupName),
            r.limits.map((l, i) => {
              const u = r.usage[i];
              return u ? `${describeLimit(l)}: ${fmtUsed(u.metric, u.current)}` : describeLimit(l);
            }).join('\n'),
          ]);
        }
        console.log(table.toString());
      } catch (err) { handleError(err); }
    });

  cmd.command('show <id>')
    .description('Show one spend limit with its current usage')
    .option('--json', 'Output raw JSON')
    .action(async (id: string, opts: { json?: boolean }) => {
      try {
        const r = await api<SpendLimitView>('GET', path(id));
        if (opts.json) { console.log(JSON.stringify(r, null, 2)); return; }
        console.log(chalk.gray('id:    ') + r.id);
        console.log(chalk.gray('user:  ') + target(r.userId, r.userEmail));
        console.log(chalk.gray('model: ') + target(r.modelId, r.modelName));
        console.log(chalk.gray('group: ') + target(r.spendGroupId, r.spendGroupName));
        if (r.orphan) console.log(chalk.yellow('A target of this limit no longer exists: it blocks nothing. Edit or remove it.'));
        console.log(chalk.bold('\nLimits:'));
        r.limits.forEach((l, i) => {
          const u = r.usage[i];
          console.log(`  ${describeLimit(l)}` + (u ? `: ${fmtUsed(u.metric, u.current)} used, ${fmtUsed(u.metric, u.remaining)} left${u.resetsAt ? `, resets ${new Date(u.resetsAt).toLocaleString()}` : ''}` : ''));
        });
      } catch (err) { handleError(err); }
    });

  limitFlag(targetFlags(cmd.command('add').description('Add a spend limit')), 'Repeat for each limit')
    .option('--json', 'Output raw JSON')
    .addHelpText('after', `${HELP}
Examples:
  routerly spend-limits add --user alice@example.com --limit cost:period:monthly:50
  routerly spend-limits add --user alice@example.com --model openai/gpt-5.2 --group team-a --limit calls:period:daily:100
`)
    .action(async (opts: Opts) => {
      try {
        const created = await api<SpendLimitConfig>('POST', '/api/spend-limits', await buildBody(opts));
        if (opts.json) { console.log(JSON.stringify(created, null, 2)); return; }
        console.log(chalk.green(`✓ Spend limit added (${created.id})`));
      } catch (err) { handleError(err); }
    });

  limitFlag(targetFlags(cmd.command('edit <id>').description('Change a spend limit. Only the flags you give are changed')), 'Repeat for each limit; replaces the current limits')
    .option('--clear-user', 'Remove the user from the targets')
    .option('--clear-model', 'Remove the model from the targets')
    .option('--clear-group', 'Remove the spend group from the targets')
    .option('--json', 'Output raw JSON')
    .addHelpText('after', `${HELP}
Examples:
  routerly spend-limits edit <id> --limit cost:period:monthly:80
  routerly spend-limits edit <id> --clear-model
`)
    .action(async (id: string, opts: Opts) => {
      try {
        const body = await buildBody(opts);
        if (Object.keys(body).length === 0) fail('Error: nothing to change. Give at least one flag.');
        const updated = await api<SpendLimitConfig>('PATCH', path(id), body);
        if (opts.json) { console.log(JSON.stringify(updated, null, 2)); return; }
        console.log(chalk.green(`✓ Spend limit "${id}" updated`));
      } catch (err) { handleError(err); }
    });

  cmd.command('remove <id>')
    .description('Remove a spend limit')
    .action(async (id: string) => {
      try {
        await api<void>('DELETE', path(id));
        console.log(chalk.green(`✓ Spend limit "${id}" removed`));
      } catch (err) { handleError(err); }
    });

  return cmd;
}

