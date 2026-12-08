import { Command } from 'commander';
import chalk from 'chalk';
import Table from 'cli-table3';
import { api, type ApiError } from '../api.js';
import { ask } from '../prompt.js';
import { withoutApiConfirmHint } from '../lib/fmt.js';

interface AuditEntry {
  id: string;
  timestamp: string;
  userId: string;
  email: string;
  endpoint: string;
  action: string;
  result: 'success' | 'forbidden' | 'error';
  details?: Record<string, unknown>;
  /** From ROUT-1234, when the service sends them. */
  revertedBy?: string[];
  revert?: { requires?: string[]; reason?: string; message?: string };
}

interface FieldChange { field: string; before?: unknown; after?: unknown; redacted?: boolean }

interface RevertResult { revertOf: string; changeId?: string; reverted: string[]; skipped: { field: string; reason: string }[] }

function fail(message: string): never {
  console.error(chalk.red(message));
  return process.exit(1);
}

const notFound = (id: string) => `Audit entry ${id} not found (or not visible to you).`;
const entryPath = (id: string) => `/api/audit/${encodeURIComponent(id)}`;

function show(v: unknown, redacted?: boolean): string {
  if (redacted) return 'value not recorded';
  if (v === undefined || v === null || v === '') return 'not set'; // same words as the dashboard
  return typeof v === 'string' ? v : JSON.stringify(v);
}

function changesOf(e: AuditEntry): FieldChange[] {
  const c = e.details?.['changes'];
  return Array.isArray(c) ? c as FieldChange[] : [];
}

/** Name of the router or profile the entry changed; its id when the caller cannot read it or it is gone. */
async function objectName(e: AuditEntry): Promise<string> {
  if (e.action.startsWith('settings:')) return 'Settings';
  const id = e.details?.['id'];
  if (typeof id !== 'string') return '-';
  const path = e.action.startsWith('router:') ? '/api/routers/' : e.action.startsWith('profile:') ? '/api/profiles/' : undefined;
  if (!path) return id;
  try {
    const o = await api<{ name?: string; label?: string }>('GET', path + encodeURIComponent(id));
    return o.name ?? o.label ?? id;
  } catch {
    return id;
  }
}

const RESULT_COLOR: Record<AuditEntry['result'], (s: string) => string> = {
  success:   chalk.green,
  forbidden: chalk.yellow,
  error:     chalk.red,
};

export function makeAuditCommand(): Command {
  const cmd = new Command('audit').description('View the audit log');

  cmd.command('list')
    .description('List audit log entries')
    .option('--user <email>', 'Filter by user email or ID')
    .option('--action <str>', 'Filter by action substring (e.g. model:create)')
    .option('--from <date>', 'Start date (ISO format, e.g. 2026-01-01)')
    .option('--to <date>', 'End date (ISO format, e.g. 2026-12-31; a date alone includes that whole day, UTC)')
    .option('--limit <n>', 'Max entries to return', '50')
    .option('--json', 'Output raw JSON')
    .addHelpText('after', `
Examples:
  routerly audit list
  routerly audit list --user admin@example.com --limit 20
  routerly audit list --action model:create --json
  routerly audit list --changes          (only entries that changed the configuration)
`)
    .option('--changes', 'Only entries that recorded a configuration change (undoable with audit revert)')
    .action(async (opts: { user?: string; action?: string; from?: string; to?: string; limit: string; json?: boolean; changes?: boolean }) => {
      const params = new URLSearchParams({ pageSize: opts.limit });
      if (opts.user)   params.set('userId', opts.user);
      if (opts.action) params.set('action', opts.action);
      if (opts.from)   params.set('from', opts.from);
      if (opts.to)     params.set('to', opts.to);
      if (opts.changes) params.set('withChanges', 'true');

      try {
        const { entries } = await api<{ entries: AuditEntry[] }>('GET', `/api/audit?${params.toString()}`);

        if (opts.json) {
          console.log(JSON.stringify(entries, null, 2));
          return;
        }

        if (entries.length === 0) {
          console.log(chalk.yellow('No audit entries found.'));
          return;
        }

        const table = new Table({
          head: ['ID', 'Timestamp', 'User', 'Action', 'Result'].map(h => chalk.cyan(h)),
        });
        for (const e of entries) {
          const colorFn = RESULT_COLOR[e.result] ?? chalk.white;
          table.push([
            e.id,
            new Date(e.timestamp).toLocaleString(),
            e.email || e.userId,
            e.action,
            colorFn(e.result),
          ]);
        }
        console.log(table.toString());
        console.log(chalk.gray(`${entries.length} entries`));
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  cmd.command('show <id>')
    .description('Show one audit entry, with the value before and after each changed field')
    .option('--json', 'Output the entry as returned by the API')
    .addHelpText('after', `
Needs the audit:read permission.

Examples:
  routerly audit show 3f2a9c1e-...
  routerly audit show 3f2a9c1e-... --json
`)
    .action(async (id: string, opts: { json?: boolean }) => {
      let e: AuditEntry;
      try {
        e = await api<AuditEntry>('GET', entryPath(id));
      } catch (err) {
        const status = (err as ApiError).status;
        if (status === 404) fail(notFound(id));
        if (status === 403) fail('You need the audit:read permission to read audit entries.');
        fail(`Error: ${(err as Error).message}`);
      }
      if (opts.json) return void console.log(JSON.stringify(e, null, 2));

      const revertOf = e.details?.['revertOf'];
      const rows: [string, string][] = [
        ['ID', e.id],
        ['When', new Date(e.timestamp).toLocaleString()],
        ['Who', e.email || e.userId],
        ['Action', e.action],
        ['Result', (RESULT_COLOR[e.result] ?? chalk.white)(e.result)],
        ['Object', await objectName(e)],
        ...(typeof revertOf === 'string' ? [['Undoes', revertOf] as [string, string]] : []),
        ...(e.revertedBy ?? []).map(r => ['Undone by', r] as [string, string]),
      ];
      if (e.revert) {
        rows.push(e.revert.reason
          ? ['Undo not available', e.revert.message ?? e.revert.reason]
          : ['Undo requires', (e.revert.requires ?? []).join(', ')]);
      }
      for (const [k, v] of rows) console.log(`${chalk.gray(k.padEnd(18))} ${v}`);

      const changes = changesOf(e);
      if (changes.length === 0) return void console.log(chalk.gray('No configuration changes recorded for this entry.'));
      const table = new Table({ head: ['Field', 'Before', 'After'].map(h => chalk.cyan(h)) });
      for (const c of changes) table.push([c.field, show(c.before, c.redacted), show(c.after, c.redacted)]);
      console.log(table.toString());
    });

  cmd.command('revert <id>')
    .description('Undo the configuration change recorded by an audit entry')
    .option('-y, --yes', 'Do not ask for confirmation')
    .option('--confirm-disable-security', 'Confirm the undo when it turns a router\'s security off')
    .option('--confirm-data-loss', 'Confirm the undo when it makes the retention stricter and deletes records')
    .option('--json', 'Output the API answer (needs --yes)')
    .addHelpText('after', `
The fields go back to the value before the change, through the same route that
made it, with your own permissions (router:write, profiles:manage or
settings:write, as the original change). A new audit entry records the undo.
Refused when the configuration changed after the entry. Undoing a change that
makes the usage retention stricter deletes records that the undo does not
bring back: it asks first, or needs --confirm-data-loss.

Examples:
  routerly audit revert 3f2a9c1e-...
  routerly audit revert 3f2a9c1e-... --yes
  routerly audit revert 3f2a9c1e-... --yes --confirm-data-loss
`)
    .action(async (id: string, opts: { yes?: boolean; confirmDisableSecurity?: boolean; confirmDataLoss?: boolean; json?: boolean }) => {
      // With --json stdout holds only the JSON: everything else goes to stderr.
      const say = opts.json ? console.error : console.log;
      if (opts.json && !opts.yes) fail('--json needs --yes: the confirmation prompt would mix with the JSON output. Nothing was changed.');

      // The summary is optional: an operator undoes router and profile changes without audit:read.
      let e: AuditEntry | undefined;
      try {
        e = await api<AuditEntry>('GET', entryPath(id));
      } catch (err) {
        const status = (err as ApiError).status;
        if (status === 404) fail(notFound(id));
        if (status !== 403) fail(`Error: ${(err as Error).message}`);
        console.error(chalk.yellow(`You cannot read audit entries (audit:read): undoing entry ${id} without a summary.`));
      }
      if (e) {
        const changes = changesOf(e);
        if (changes.length === 0) fail(`Entry ${id} records no configuration change: nothing to undo.`);
        const by = e.revertedBy?.[0];
        if (by) fail(`Entry ${id} was already undone by ${by} (routerly audit show ${by}). Nothing was changed.`);
        say(`Undo ${e.action} on ${await objectName(e)}:`);
        for (const c of changes) say(`  ${c.field}: ${show(c.after, c.redacted)} -> ${show(c.before, c.redacted)}`);
      }

      if (!opts.yes) {
        if (!process.stdin.isTTY) fail('Undoing a change needs confirmation: run in a terminal or pass --yes. Nothing was changed.');
        const { ok } = await ask([{ type: 'confirm', name: 'ok', message: e ? 'Undo this change?' : `Undo change ${id}?`, default: false }]) as { ok: boolean };
        if (!ok) return void console.log('Cancelled.');
      }

      let confirmDisableSecurity = opts.confirmDisableSecurity === true;
      let confirmDataLoss = opts.confirmDataLoss === true;
      let res: RevertResult;
      for (;;) {
        try {
          res = await api<RevertResult>('POST', `${entryPath(id)}/revert`, {
            ...(confirmDisableSecurity ? { confirmDisableSecurity: true } : {}),
            ...(confirmDataLoss ? { confirmDataLoss: true } : {}),
          });
          break;
        } catch (err) {
          const ae = err as ApiError;
          if (opts.json && ae.body !== undefined) {
            console.log(JSON.stringify(ae.body, null, 2));
            return process.exit(1);
          }
          if (ae.code === 'security_disable_unconfirmed' && !confirmDisableSecurity) {
            console.error(chalk.yellow(withoutApiConfirmHint(ae.message)));
            if (process.stdin.isTTY && !opts.json) {
              const { ok } = await ask([{ type: 'confirm', name: 'ok', message: 'Undo anyway and turn security off?', default: false }]) as { ok: boolean };
              if (ok) { confirmDisableSecurity = true; continue; }
            }
            fail('Pass --confirm-disable-security to confirm. Nothing was changed.');
          }
          if (ae.code === 'data_loss_unconfirmed' && !confirmDataLoss) {
            console.error(chalk.yellow(withoutApiConfirmHint(ae.message)));
            if (process.stdin.isTTY && !opts.json) {
              const { ok } = await ask([{ type: 'confirm', name: 'ok', message: 'Undo anyway and delete the records beyond the restored limit?', default: false }]) as { ok: boolean };
              if (ok) { confirmDataLoss = true; continue; }
            }
            fail('Pass --confirm-data-loss to confirm. Nothing was changed.');
          }
          if (ae.status === 409 && ae.code === 'config_change_conflict') {
            const fields = ((ae.body as { fields?: { field: string; expected: unknown; current: unknown }[] } | undefined)?.fields) ?? [];
            fail(['Not undone: the configuration changed after this entry.',
              ...fields.map(f => f.field === '*' ? '  the router or profile no longer exists' : `  ${f.field}: expected ${show(f.expected)}, now ${show(f.current)}`)].join('\n'));
          }
          if (ae.status === 404 && ae.code === undefined) fail(notFound(id));
          fail(`Not undone: ${ae.message}`);
        }
      }

      if (opts.json) return void console.log(JSON.stringify(res, null, 2));
      console.log(chalk.green(`Undone ${id}.`));
      if (res.reverted.length) console.log(`Restored: ${res.reverted.join(', ')}`);
      if (res.skipped.length) console.log(`Skipped: ${res.skipped.map(s => `${s.field} (${s.reason === 'redacted' ? 'value not recorded' : 'cannot be undone'})`).join(', ')}`);
    });

  return cmd;
}
