import { Command } from 'commander';
import chalk from 'chalk';
import Table from 'cli-table3';
import { api } from '../api.js';
import type { ProviderRepo, Settings } from '@routerly/shared';

/** One row of POST /api/catalog/refresh and GET /api/catalog/status. */
interface RepoStatus {
  url: string;
  enabled?: boolean;
  resolvedFile: string | null;
  updatedAt: string | null;
  lastChecked: string | null;
  error: string | null;
  /** Set by the service: models of the repository, how many are verified (proposed) and when the latest was verified. */
  totalModels?: number;
  verifiedModels?: number;
  verifiedAt?: string | null;
}

/** The one line that says how much of a repository the product proposes (only verified models are). */
function verifiedLine(s: RepoStatus): string {
  if (s.totalModels === undefined) return '';
  return s.verifiedAt
    ? chalk.gray(`  ${s.verifiedModels} of ${s.totalModels} models verified, last verified ${s.verifiedAt}`)
    : chalk.yellow(`  0 of ${s.totalModels} models verified: no model is proposed`);
}

async function getRepos(): Promise<ProviderRepo[]> {
  const settings = await api<Settings>('GET', '/api/settings');
  return settings.providerRepos ?? [];
}

async function putRepos(repos: ProviderRepo[]): Promise<void> {
  await api<Settings>('PUT', '/api/settings', { providerRepos: repos });
}

function isHttpUrl(url: string): boolean {
  try { const p = new URL(url).protocol; return p === 'http:' || p === 'https:'; } catch { return false; }
}

function fail(msg: string): never {
  console.error(chalk.red(msg));
  process.exit(1);
}

export function makeCatalogCommand(): Command {
  const cmd = new Command('catalog').description('Manage provider catalog repositories');

  const repos = cmd.command('repos').description('Manage catalog repository sources');

  repos.command('list')
    .description('List configured catalog repositories')
    .option('--json', 'Output as JSON')
    .action(async (opts: { json?: boolean }) => {
      try {
        const list = await getRepos();
        if (opts.json) {
          console.log(JSON.stringify(list, null, 2));
          return;
        }
        if (!list.length) {
          // Same rule as the service and the dashboard: an empty list means the built-in default repository.
          console.log(chalk.gray('No catalog repositories configured. The default Routerly public catalog is used.'));
          return;
        }
        const table = new Table({
          head: ['URL', 'Channel', 'Enabled'].map(h => chalk.cyan(h)),
        });
        for (const r of list) {
          table.push([r.url, r.channel ?? '', r.enabled ? chalk.green('yes') : chalk.gray('no')]);
        }
        console.log(table.toString());
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  repos.command('add <url>')
    .description('Add a catalog repository')
    .option('--channel <channel>', 'Release channel (e.g. stable, latest)')
    .action(async (url: string, opts: { channel?: string }) => {
      try {
        let protocol = '';
        try { protocol = new URL(url).protocol; } catch { /* invalid URL, rejected below */ }
        if (protocol !== 'http:' && protocol !== 'https:') {
          console.error(chalk.red(`Invalid repository URL (http or https required): ${url}`));
          process.exit(1);
        }
        const list = await getRepos();
        if (list.some(r => r.url === url)) {
          console.error(chalk.red(`Repository already exists: ${url}`));
          process.exit(1);
        }
        const entry: ProviderRepo = { url, enabled: true };
        if (opts.channel) entry.channel = opts.channel;
        await putRepos([...list, entry]);
        console.log(chalk.green(`Added: ${url}`));
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  repos.command('remove <url>')
    .description('Remove a catalog repository by URL')
    .action(async (url: string) => {
      try {
        const list = await getRepos();
        const next = list.filter(r => r.url !== url);
        if (next.length === list.length) {
          console.error(chalk.red(`Repository not found: ${url}`));
          process.exit(1);
        }
        await putRepos(next);
        console.log(chalk.green(`Removed: ${url}`));
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  repos.command('enable <url>')
    .description('Enable a catalog repository')
    .action(async (url: string) => {
      try {
        const list = await getRepos();
        const repo = list.find(r => r.url === url);
        if (!repo) {
          console.error(chalk.red(`Repository not found: ${url}`));
          process.exit(1);
        }
        repo.enabled = true;
        await putRepos(list);
        console.log(chalk.green(`Enabled: ${url}`));
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  repos.command('disable <url>')
    .description('Disable a catalog repository')
    .action(async (url: string) => {
      try {
        const list = await getRepos();
        const repo = list.find(r => r.url === url);
        if (!repo) {
          console.error(chalk.red(`Repository not found: ${url}`));
          process.exit(1);
        }
        repo.enabled = false;
        await putRepos(list);
        console.log(chalk.green(`Disabled: ${url}`));
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  repos.command('probe <url>')
    .description('Check that a repository URL serves a valid catalog (does not change the list)')
    .option('--json', 'Output the probe response as JSON')
    .action(async (url: string, opts: { json?: boolean }) => {
      try {
        if (!isHttpUrl(url)) fail(`Invalid repository URL (http or https required): ${url}`);
        const res = await api<{ ok: boolean; error?: string; errorCauses?: unknown[] }>('GET', `/api/catalog/probe?url=${encodeURIComponent(url)}`);
        if (opts.json) console.log(JSON.stringify(res, null, 2));
        else console.log(res.ok ? chalk.green('ok') : chalk.red(`error: ${res.error ?? 'unknown'}`));
        if (!res.ok) process.exit(1);
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  repos.command('edit <url>')
    .description('Change the URL or channel of a catalog repository (position and enabled state are kept)')
    .option('--url <newUrl>', 'New repository URL')
    .option('--channel <channel>', 'Release channel (e.g. stable, latest)')
    .option('--clear-channel', 'Remove the channel (use the repository default)')
    .action(async (url: string, opts: { url?: string; channel?: string; clearChannel?: boolean }) => {
      try {
        if (opts.url === undefined && opts.channel === undefined && !opts.clearChannel) {
          fail('Nothing to change: pass --url, --channel or --clear-channel');
        }
        if (opts.channel !== undefined && opts.clearChannel) fail('Use either --channel or --clear-channel, not both');
        if (opts.url !== undefined && !isHttpUrl(opts.url)) fail(`Invalid repository URL (http or https required): ${opts.url}`);
        const list = await getRepos();
        const repo = list.find(r => r.url === url);
        if (!repo) fail(`Repository not found: ${url}`);
        if (opts.url !== undefined && opts.url !== url && list.some(r => r.url === opts.url)) {
          fail(`Repository already exists: ${opts.url}`);
        }
        if (opts.url !== undefined) repo.url = opts.url;
        if (opts.channel !== undefined) repo.channel = opts.channel;
        if (opts.clearChannel) delete repo.channel;
        await putRepos(list);
        console.log(chalk.green(`Updated: ${repo.url}`));
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  repos.command('move <url>')
    .description('Reorder a catalog repository (order is priority: the first is checked first)')
    .option('--to <position>', 'New 1-based position')
    .option('--up', 'Move one position up')
    .option('--down', 'Move one position down')
    .option('--first', 'Move to the first position')
    .option('--last', 'Move to the last position')
    .action(async (url: string, opts: { to?: string; up?: boolean; down?: boolean; first?: boolean; last?: boolean }) => {
      try {
        const chosen = [opts.to !== undefined, opts.up, opts.down, opts.first, opts.last].filter(Boolean).length;
        if (chosen !== 1) fail('Pass exactly one of --to, --up, --down, --first, --last');
        const list = await getRepos();
        const from = list.findIndex(r => r.url === url);
        if (from < 0) fail(`Repository not found: ${url}`);
        let to = from;
        if (opts.to !== undefined) {
          const n = Number(opts.to);
          if (!Number.isInteger(n) || n < 1 || n > list.length) fail(`Invalid position: ${opts.to} (1-${list.length})`);
          to = n - 1;
        } else if (opts.up) to = Math.max(0, from - 1);
        else if (opts.down) to = Math.min(list.length - 1, from + 1);
        else if (opts.first) to = 0;
        else to = list.length - 1;
        // Always write, even when the position is unchanged: the service enforces settings:write
        // (a viewer must be refused the same way as for probe/edit, not get a silent no-op).
        const [item] = list.splice(from, 1);
        list.splice(to, 0, item!);
        await putRepos(list);
        console.log(chalk.green(`Moved: ${url} -> position ${to + 1} of ${list.length}`));
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  cmd.command('refresh')
    .description('Re-check every catalog repository now and print the result')
    .option('--json', 'Output the repository status as JSON')
    .action(async (opts: { json?: boolean }) => {
      try {
        const status = await api<RepoStatus[]>('POST', '/api/catalog/refresh');
        if (opts.json) {
          console.log(JSON.stringify(status, null, 2));
          return;
        }
        console.log(chalk.green('Catalog cache refreshed.'));
        for (const s of Array.isArray(status) ? status : []) {
          const state = s.error ? chalk.red(`error: ${s.error}`) : s.enabled === false ? chalk.gray('disabled') : chalk.green('ok');
          console.log(`  ${s.url}  ${state}${verifiedLine(s)}`);
        }
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  cmd.command('status')
    .description('Show each catalog repository: last check, and how many of its models are verified (only those are proposed)')
    .option('--json', 'Output the repository status as JSON (totalModels, verifiedModels, verifiedAt)')
    .action(async (opts: { json?: boolean }) => {
      try {
        const status = await api<RepoStatus[]>('GET', '/api/catalog/status');
        if (opts.json) { console.log(JSON.stringify(status, null, 2)); return; }
        for (const s of Array.isArray(status) ? status : []) {
          const state = s.error ? chalk.red(`error: ${s.error}`) : s.enabled === false ? chalk.gray('disabled') : chalk.green('ok');
          console.log(`${s.url}  ${state}  checked ${s.lastChecked ?? '—'}${verifiedLine(s)}`);
        }
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  return cmd;
}
