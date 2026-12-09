import { lstatSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { Command, Option } from 'commander';
import chalk from 'chalk';
import Table from 'cli-table3';
import type { ConfigImportItem, ConfigImportPreview, ConfigImportResult } from '@routerly/shared';
import { api, ApiError } from '../api.js';
import { ask } from '../prompt.js';

const PASSPHRASE_VAR = 'ROUTERLY_CONFIG_PASSPHRASE';

function fail(message: string): never {
  console.error(chalk.red(message));
  return process.exit(1);
}

/** The passphrase never comes from an argument: the variable, else a prompt without echo, on stderr to keep stdout clean. */
async function readPassphrase(confirm: boolean): Promise<string> {
  const fromEnv = process.env[PASSPHRASE_VAR];
  if (fromEnv) return fromEnv;
  if (!process.stdin.isTTY) fail(`A passphrase is needed: set ${PASSPHRASE_VAR} or run in a terminal.`);
  const answers = await ask([
    { type: 'password', name: 'passphrase', message: 'Passphrase:' },
    ...(confirm ? [{ type: 'password', name: 'again', message: 'Repeat the passphrase:' }] : []),
  ], { output: process.stderr }) as { passphrase: string; again?: string };
  if (confirm && answers.again !== answers.passphrase) fail('The two passphrases differ.');
  return answers.passphrase;
}

/** Written aside with mode 0600 and renamed: the content is never readable with the permissions of an older file. */
function writePrivate(path: string, content: string): void {
  const target = statSync(path, { throwIfNoEntry: false });
  // A pipe, a device or a broken link is written through: renaming over it would destroy it.
  if (target ? !target.isFile() : lstatSync(path, { throwIfNoEntry: false })) return writeFileSync(path, content, { mode: 0o600 });
  const dest = target ? realpathSync(path) : path;
  const temp = `${dest}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(temp, content, { flag: 'wx', mode: 0o600 });
    renameSync(temp, dest);
  } catch (err) {
    rmSync(temp, { force: true });
    throw err;
  }
}

export function makeExportCommand(): Command {
  return new Command('export')
    .description('Export the configuration to a file (no secrets unless asked)')
    .option('--sections <names>', 'Comma-separated: connections,models,spendGroups,profiles,routers,experiments (default: all)')
    .option('--with-tokens', 'Include router and experiment tokens, encrypted with a passphrase')
    .option('--with-credentials', 'Include provider credentials, encrypted with a passphrase')
    .option('-o, --output <file>', 'Write to a file readable only by you (default: standard output)')
    .addHelpText('after', `
The passphrase of the secrets is asked twice on the terminal, or read from
${PASSPHRASE_VAR}. It is never taken as an argument.

Examples:
  routerly export -o routerly-config.json
  routerly export --sections routers,profiles
  routerly export --with-tokens --with-credentials -o full.json
`)
    .action(async (opts: { sections?: string; withTokens?: boolean; withCredentials?: boolean; output?: string }) => {
      const secrets = opts.withTokens || opts.withCredentials;
      const body = {
        ...(opts.sections !== undefined ? { sections: opts.sections.split(',').map(s => s.trim()).filter(Boolean) } : {}),
        ...(opts.withTokens ? { includeTokens: true } : {}),
        ...(opts.withCredentials ? { includeCredentials: true } : {}),
        ...(secrets ? { passphrase: await readPassphrase(true) } : {}),
      };
      try {
        const json = JSON.stringify(await api('POST', '/api/config/export', body), null, 2);
        if (!opts.output) return void console.log(json);
        writePrivate(opts.output, `${json}\n`);
        console.error(chalk.green(`Configuration exported to ${opts.output}`));
      } catch (err) {
        fail(`Error: ${(err as Error).message}`);
      }
    });
}

const detailText = (detail?: { path: string; message: string }[]) => (detail ?? []).map(d => `${d.path}: ${d.message}`).join('; ');

function actionText(item: ConfigImportItem, replace: boolean): string {
  if (item.action === 'update') return replace ? 'replace' : 'skip (use --on-conflict replace)';
  if (item.action === 'conflict') return `conflict: ${item.code}`;
  return item.action;
}

function itemNotes(item: ConfigImportItem): string {
  const add = item.tokens?.add ?? 0;
  return [
    detailText(item.detail),
    item.changes?.length ? `changes: ${item.changes.map(c => c.field).join(', ')}` : '',
    ...(item.notes ?? []).map(n => (n.fields?.length ? `${n.note}: ${n.fields.join(', ')}` : n.note)),
    add ? `${add} token${add === 1 ? '' : 's'} to add` : '',
    ...(item.tokens?.skipped ?? []).map(t => `token ${t.id} left out: ${t.code}`),
  ].filter(Boolean).join('\n');
}

function printPreview(plan: ConfigImportPreview, replace: boolean): void {
  for (const section of new Set(plan.items.map(i => i.section))) {
    const table = new Table({ head: ['Element', 'Action', 'Details'].map(h => chalk.cyan(h)) });
    for (const item of plan.items.filter(i => i.section === section)) {
      table.push([item.name && item.name !== item.id ? `${item.name} (${item.id})` : item.id, actionText(item, replace), itemNotes(item)]);
    }
    console.log(`\n${chalk.bold(section)}\n${table.toString()}`);
  }
  const { create, update, unchanged, conflict } = plan.counts;
  console.log(`\nTotal: ${create} to create, ${update} ${replace ? 'to replace' : 'different (kept as they are)'}, ${unchanged} unchanged, ${conflict} in conflict`);
  if (plan.secrets === 'ignored') console.log(chalk.yellow('Secrets ignored: routers and experiments get no token, connections no credentials.'));
}

function printResult(result: ConfigImportResult): void {
  const name = (e: { section: string; id: string }) => `${e.section} ${e.id}`;
  for (const a of result.applied) console.log(`${a.updated ? 'Replaced' : 'Created'}: ${name(a)}${a.notClearable?.length ? ` (left as on this instance: ${a.notClearable.join(', ')})` : ''}`);
  for (const s of result.skipped) console.log(`Skipped: ${name(s)}: ${s.reason}${s.detail?.length ? ` (${detailText(s.detail)})` : ''}`);
  for (const t of result.tokensSkipped) console.log(`Token left out: ${t.section} ${t.owner} ${t.id}: ${t.code}`);
  if (result.failed) console.log(`Failed: ${name(result.failed)} at ${result.failed.step} (${result.failed.status}): ${JSON.stringify(result.failed.error)}`);
  for (const r of result.rolledBack) console.log(`Removed again: ${name(r)}`);
  for (const n of result.notRolledBack) console.log(`Left in place: ${name(n)}: ${n.reason}${n.fields?.length ? ` (${n.fields.join(', ')})` : ''}${n.backup ? ` - copy: ${n.backup}` : ''}`);
  for (const b of result.backups) console.log(`Backup (on the server): ${b}`);
  console.log(`Outcome: ${result.outcome} (${result.counts.applied} applied, ${result.counts.skipped} skipped, ${result.counts.unchanged} unchanged)`);
}

export function makeImportCommand(): Command {
  return new Command('import')
    .description('Import a configuration file: preview, then confirm')
    .argument('<file>', 'File written by routerly export')
    .option('--dry-run', 'Show what would happen and write nothing')
    .addOption(new Option('--on-conflict <choice>', 'Existing elements that differ').choices(['skip', 'replace']).default('skip'))
    .option('--ignore-secrets', 'Import a file with secrets without opening them (no tokens, no credentials)')
    .option('-y, --yes', 'Do not ask for confirmation')
    .addHelpText('after', `
The passphrase of a file with secrets is asked on the terminal, or read from
${PASSPHRASE_VAR}.

Examples:
  routerly import routerly-config.json --dry-run
  routerly import routerly-config.json --on-conflict replace
  routerly import full.json --yes
`)
    .action(async (file: string, opts: { dryRun?: boolean; onConflict: 'skip' | 'replace'; ignoreSecrets?: boolean; yes?: boolean }) => {
      let document: { secrets?: unknown } | null;
      try {
        document = JSON.parse(readFileSync(file, 'utf-8')) as { secrets?: unknown } | null;
      } catch (err) {
        fail(`Error: cannot read ${file}: ${err instanceof SyntaxError ? 'not valid JSON' : (err as Error).message}`);
      }
      const request = {
        document,
        ...(opts.ignoreSecrets ? { ignoreSecrets: true } : document?.secrets !== undefined ? { passphrase: await readPassphrase(false) } : {}),
      };
      const replace = opts.onConflict === 'replace';
      try {
        const plan = await api<ConfigImportPreview>('POST', '/api/config/import/preview', request);
        printPreview(plan, replace);
        if (opts.dryRun) return;
        if (plan.counts.create + (replace ? plan.counts.update : 0) === 0) return void console.log('Nothing to import.');
        if (!opts.yes) {
          if (!process.stdin.isTTY) fail('Importing needs confirmation: run in a terminal or pass --yes. Nothing was changed.');
          const { ok } = await ask([{ type: 'confirm', name: 'ok', message: 'Import this configuration?', default: false }]) as { ok: boolean };
          if (!ok) return void console.log('Cancelled. Nothing was changed.');
        }
        printResult(await api<ConfigImportResult>('POST', '/api/config/import', { ...request, baseRevision: plan.baseRevision, onConflict: opts.onConflict }));
      } catch (err) {
        const body = err instanceof ApiError ? (err.body as Partial<ConfigImportResult> | undefined) : undefined;
        if (body?.outcome && body.counts) printResult(body as ConfigImportResult);
        fail(`Error: ${(err as Error).message}`);
      }
    });
}
