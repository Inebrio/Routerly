import { Command } from 'commander';
import chalk from 'chalk';
import Table from 'cli-table3';
import { api, ApiError } from '../api.js';
import type { ResilienceSnapshot, ResilienceState } from '@routerly/shared';

const STATE_COLOR: Record<ResilienceState, (s: string) => string> = {
  closed:     chalk.green,
  'half-open': chalk.yellow,
  open:       chalk.red,
};

/** Local date and time of an instant; also used by `connections quota/list` (ROUT-1277). */
export function fmtTime(ms: number | undefined): string {
  return ms === undefined ? chalk.gray('-') : new Date(ms).toLocaleString();
}

export function makeResilienceCommand(): Command {
  const cmd = new Command('resilience').description('View and manage circuit-breaker resilience state');

  cmd.command('status')
    .description('Show current resilience (circuit-breaker) state per connection and model')
    .option('--json', 'Output raw JSON')
    .addHelpText('after', `
Examples:
  routerly resilience status
  routerly resilience status --json
`)
    .action(async (opts: { json?: boolean }) => {
      try {
        const snapshot = await api<ResilienceSnapshot>('GET', '/api/resilience');

        if (opts.json) {
          console.log(JSON.stringify(snapshot, null, 2));
          return;
        }

        if (snapshot.entries.length === 0) {
          console.log(chalk.yellow('No resilience entries recorded yet.'));
          return;
        }

        const table = new Table({
          head: ['Level', 'ID', 'State', 'Last fault', 'Failures', 'Opened at', 'Cooldown until', 'Reason', 'Window', 'Term source', 'Lockout until']
            .map(h => chalk.cyan(h)),
        });
        for (const e of snapshot.entries) {
          const colorFn = STATE_COLOR[e.state] ?? chalk.white;
          table.push([
            e.key.level,
            e.key.id,
            colorFn(e.state),
            e.lastFault ?? chalk.gray('-'),
            String(e.failureCount),
            fmtTime(e.openedAt),
            fmtTime(e.cooldownUntil),
            // ROUT-1200: why the pause exists and where its end comes from; a dash when the entry names none.
            e.reason ?? chalk.gray('-'),
            e.window ?? chalk.gray('-'),
            e.origin ?? chalk.gray('-'),
            fmtTime(e.lockoutUntil),
          ]);
        }
        console.log(table.toString());
        console.log(chalk.gray(`${snapshot.entries.length} entries — generated at ${new Date(snapshot.generatedAt).toLocaleString()}`));
      } catch (err) {
        if (err instanceof ApiError) console.error(chalk.red(`API error ${err.status}: ${err.message}`));
        else console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  cmd.command('reset')
    .description('Reset resilience state (circuit breaker) for a specific key, or all state if omitted')
    .option('--level <level>', 'Resilience level: connection or model (requires --id)')
    .option('--id <id>', 'ID within the given level (requires --level)')
    .option('--include-models', "With --level connection: also end the provider-limit pauses of the connection's models (a model lockout of another cause stays)")
    .addHelpText('after', `
Examples:
  routerly resilience reset
  routerly resilience reset --level connection --id openai
  routerly resilience reset --level connection --id c1 --include-models
  routerly resilience reset --level model --id gpt-4
`)
    .action(async (opts: { level?: string; id?: string; includeModels?: boolean }) => {
      if (opts.includeModels && opts.level !== 'connection') {
        console.error(chalk.red('Error: --include-models only works with --level connection --id <connection id>.'));
        process.exit(1);
      }
      const body: { level?: string; id?: string; includeModels?: true } = {};
      if (opts.level) body.level = opts.level;
      if (opts.id) body.id = opts.id;
      if (opts.includeModels) body.includeModels = true;

      try {
        const res = await api<{ ok: true; modelIds?: string[] }>('POST', '/api/resilience/reset', body);
        if (opts.level && opts.id) {
          console.log(chalk.green(`✓ Reset resilience state for ${opts.level} "${opts.id}".`));
          if (res?.modelIds) console.log(res.modelIds.length ? `  Model pauses ended: ${res.modelIds.join(', ')}` : chalk.gray('  No model of this connection was paused.'));
        } else {
          console.log(chalk.green('✓ Reset all resilience state.'));
        }
      } catch (err) {
        if (err instanceof ApiError) console.error(chalk.red(`API error ${err.status}: ${err.message}`));
        else console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  return cmd;
}
