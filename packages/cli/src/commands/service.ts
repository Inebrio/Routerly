import { Command } from 'commander';
import chalk from 'chalk';
import Table from 'cli-table3';
import { api, ApiError } from '../api.js';
import { getCurrentAccount, requireAccount } from '../store.js';
import { formatUptime } from './status.js';
import type { Settings, SweepStatus, UsageFileStats, UsageRetentionConfig, UsageStorage } from '@routerly/shared';
import { LOG_LEVELS } from '@routerly/shared';
import { ask } from '../prompt.js';
import { fmtBytes, withoutApiConfirmHint } from '../lib/fmt.js';

interface SystemInfo {
  version: string;
  uptimeSeconds: number;
  nodeVersion: string;
}

function parseRetentionInt(flag: string, value: string): number {
  if (!/^\d+$/.test(value) || parseInt(value, 10) < 1) {
    throw new Error(`${flag} must be a positive integer (got "${value}")`);
  }
  return parseInt(value, 10);
}

function parseBool(flag: string, value: string): boolean {
  if (value !== 'true' && value !== 'false') {
    throw new Error(`${flag} must be true or false (got "${value}")`);
  }
  return value === 'true';
}

/** `2026-11-07 10:00` (UTC, as the service stores it). */
function fmtWhen(iso: string): string {
  return `${iso.slice(0, 16).replace('T', ' ')} UTC`;
}

function fileLine(f: UsageFileStats): string {
  if (f.bytes === 0 && f.records === 0) return 'empty';
  const parts = [fmtBytes(f.bytes), `${f.records.toLocaleString('en-US')} record${f.records === 1 ? '' : 's'}`];
  if (f.oldestAt) parts.push(`oldest ${fmtWhen(f.oldestAt)}`);
  return parts.join(', ');
}

function removedText(r: SweepStatus['removed']): string {
  const n = (v: number) => v.toLocaleString('en-US');
  return `removed ${n(r.usage)} usage, ${n(r.activity)} activity, ${n(r.traceContent)} trace text${r.traceContent === 1 ? '' : 's'}`;
}

/** What the retention sweep did, one entry per line (ROUT-1243). `removed` is the last finished round, so it sits with its outcome. */
export function sweepLines(s: SweepStatus | null): string[] {
  if (!s) return [chalk.gray('not run since the service started')];
  const lines: string[] = [];
  if (s.running) lines.push(`running (started ${fmtWhen(s.lastStartedAt)})`);
  if (s.lastFinishedAt === null) return lines;
  if (s.lastError) {
    lines.push(chalk.red(`last error ${fmtWhen(s.lastError.at)}: ${s.lastError.message}`));
    lines.push(`${removedText(s.removed)} in that round`);
    lines.push(s.lastSuccessAt ? `last success ${fmtWhen(s.lastSuccessAt)}` : chalk.gray('no successful round since the service started'));
  } else {
    lines.push(`last success ${fmtWhen(s.lastSuccessAt ?? s.lastFinishedAt)}, ${removedText(s.removed)}`);
  }
  return lines;
}

export function makeServiceCommand(): Command {
  const cmd = new Command('service').description('Control the Routerly service');

  cmd.command('status')
    .description('Show current service configuration, the size of the usage history and the retention sweep')
    .option('--json', 'Output as JSON')
    .addHelpText('after', `
Examples:
  # Show version, uptime, port, models, routers, history size and the last retention sweep
  routerly service status

  # The same as JSON (storage is null when you may not read it or the service is older)
  routerly service status --json
`)
    .action(async (opts: { json?: boolean }) => {
      const account = await getCurrentAccount();
      if (!account) {
        if (opts.json) { console.error('Not logged in. Run: routerly auth login'); process.exit(1); }
        console.log(chalk.yellow('Not logged in. Run: routerly auth login'));
        return;
      }

      try {
        const [info, settings, models, routers] = await Promise.all([
          api<SystemInfo>('GET', '/api/system/info').catch(() => null),
          api<Settings & { listeningAddresses?: string[] }>('GET', '/api/settings'),
          api<unknown[]>('GET', '/api/models'),
          api<unknown[]>('GET', '/api/routers'),
        ]);
        // Reading the storage needs settings:read and a service that has the route: unavailable is not an error.
        let storage: UsageStorage | null = null;
        try { storage = (await api<UsageStorage>('GET', '/api/usage/storage')) ?? null; } catch { /* not available */ }

        if (opts.json) {
          console.log(JSON.stringify({
            server: account.serverUrl,
            ...(info ? { version: info.version, uptimeSeconds: info.uptimeSeconds } : {}),
            port: settings.port,
            host: settings.host,
            dashboardEnabled: settings.dashboardEnabled,
            logLevel: settings.logLevel,
            usageRetention: settings.usageRetention ?? null,
            traceContentRetentionHours: settings.traceContentRetentionHours ?? 24,
            defaultLanguage: settings.defaultLanguage ?? null,
            models: models.length,
            routers: routers.length,
            listeningAddresses: settings.listeningAddresses ?? [],
            storage,
          }, null, 2));
          return;
        }

        console.log(chalk.bold('\nRouterly service status\n'));
        console.log(`  ${chalk.cyan('Server:')}        ${account.serverUrl}`);
        if (info) {
          console.log(`  ${chalk.cyan('Version:')}       ${info.version}`);
          console.log(`  ${chalk.cyan('Uptime:')}        ${formatUptime(info.uptimeSeconds)}`);
        }
        console.log(`  ${chalk.cyan('Port:')}          ${settings.port}`);
        console.log(`  ${chalk.cyan('Host:')}          ${settings.host}`);
        console.log(`  ${chalk.cyan('Dashboard:')}     ${settings.dashboardEnabled ? chalk.green('enabled') : chalk.gray('disabled')}`);
        console.log(`  ${chalk.cyan('Log level:')}     ${settings.logLevel}`);
        const retention = settings.usageRetention;
        const retentionParts: string[] = [];
        if (retention?.maxAgeDays !== undefined) retentionParts.push(`${retention.maxAgeDays}d`);
        if (retention?.maxSizeMb !== undefined) retentionParts.push(`${retention.maxSizeMb}MB`);
        console.log(`  ${chalk.cyan('Usage retention:')} ${retentionParts.length > 0 ? retentionParts.join(', ') : chalk.gray('not configured')}`);
        console.log(`  ${chalk.cyan('Trace text kept:')} ${settings.traceContentRetentionHours ?? 24}h`);
        if (storage) {
          console.log(`  ${chalk.cyan('Usage history:')}  ${fileLine(storage.usage)}`);
          console.log(`  ${chalk.cyan('Activity log:')}   ${fileLine(storage.activity)}`);
          const [first, ...rest] = sweepLines(storage.sweep);
          console.log(`  ${chalk.cyan('Retention sweep:')} ${first}`);
          for (const line of rest) console.log(`                   ${line}`);
        } else {
          console.log(`  ${chalk.cyan('Storage:')}       ${chalk.gray('not available')}`);
        }
        console.log(`  ${chalk.cyan('Default language:')} ${settings.defaultLanguage ?? chalk.gray('en (default)')}`);
        console.log(`  ${chalk.cyan('Models:')}        ${models.length}`);
        console.log(`  ${chalk.cyan('Routers:')}      ${routers.length}`);
        for (const address of settings.listeningAddresses ?? []) {
          console.log(`  ${chalk.cyan('Listening at:')}  ${address}`);
        }
        console.log();
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  cmd.command('configure')
    .description('Update service settings')
    .addHelpText('after', `
Examples:
  # Change the listening port
  routerly service configure --port 8080

  # Increase log verbosity
  routerly service configure --log-level debug

  # Bind to all network interfaces
  routerly service configure --host 0.0.0.0

  # Production hardening: specific port, reduced logging
  routerly service configure \\
    --port 443 --host 0.0.0.0 --log-level warn

  # Enable Prometheus metrics endpoint
  routerly service configure --metrics true

  # Require a Bearer token to access /metrics
  routerly service configure --metrics-token mysecret

  # Remove the metrics token (open access)
  routerly service configure --metrics-token ""

  # Publish the URL clients should use, and require 2FA for every user
  routerly service configure --public-url https://routerly.example.com --require-mfa true

  # Drop usage history older than 30 days
  routerly service configure --usage-retention-days 30

  # Cap usage history at 500MB, dropping oldest records first
  routerly service configure --usage-retention-max-mb 500

  # Clear the age limit, keeping the size cap (empty string clears, same convention as --metrics-token)
  routerly service configure --usage-retention-days ""

  # Set the instance-wide default dashboard language (used until a user picks their own)
  routerly service configure --default-language de

  # A stricter retention deletes records and undoing it does not bring them back:
  # you are asked first, or pass --yes
  routerly service configure --usage-retention-days 7 --yes
`)
    .option('--port <port>', 'HTTP port to listen on')
    .option('--host <host>', 'Host to bind to')
    .option('--dashboard <bool>', 'Enable/disable dashboard (true|false)')
    .option('--log-level <level>', 'Log level: fatal|error|warn|info|debug|trace')
    .option('--metrics <bool>', 'Enable/disable Prometheus /metrics endpoint (true|false)')
    .option('--metrics-token <token>', 'Optional Bearer token to protect /metrics (empty string removes it)')
    .option('--public-url <url>', 'External URL clients use to reach the service')
    .option('--require-mfa <bool>', 'Require two-factor authentication for all users (true|false)')
    .option('--usage-retention-days <n>', 'Drop usage history records older than N days (empty string clears it)')
    .option('--usage-retention-max-mb <n>', 'Cap usage history file size in MB, dropping oldest records first (empty string clears it)')
    .option('--trace-content-retention-hours <n>', 'Hours captured prompt/response text is kept (default 24, 0 = never stored; lowering it deletes older text within a minute). Needs settings:write and trace:capture')
    .option('--default-language <code>', 'Instance-wide default dashboard language for users who haven\'t picked their own yet')
    .option('--yes', 'Confirm a stricter retention that deletes records, without asking')
    .action(async (opts: {
      port?: string; host?: string; dashboard?: string;
      logLevel?: string; metrics?: string; metricsToken?: string;
      publicUrl?: string; requireMfa?: string;
      usageRetentionDays?: string; usageRetentionMaxMb?: string; traceContentRetentionHours?: string;
      defaultLanguage?: string; yes?: boolean;
    }) => {
      const patch: Partial<Settings> = {};
      try {
        // Validate before any request so a bad value never reaches the service.
        for (const [flag, v] of [['--usage-retention-days', opts.usageRetentionDays], ['--usage-retention-max-mb', opts.usageRetentionMaxMb]] as const) {
          if (v) parseRetentionInt(flag, v);
        }
        if (opts.logLevel !== undefined && !(LOG_LEVELS as readonly string[]).includes(opts.logLevel)) {
          throw new Error(`--log-level must be one of: ${LOG_LEVELS.join(', ')}`);
        }
        for (const [flag, v] of [['--dashboard', opts.dashboard], ['--metrics', opts.metrics], ['--require-mfa', opts.requireMfa]] as const) {
          if (v !== undefined) parseBool(flag, v);
        }
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
      if (opts.port) patch.port = parseInt(opts.port, 10);
      if (opts.host) patch.host = opts.host;
      if (opts.dashboard !== undefined) patch.dashboardEnabled = parseBool('--dashboard', opts.dashboard);
      if (opts.logLevel !== undefined) patch.logLevel = opts.logLevel as Settings['logLevel'];
      if (opts.metrics !== undefined) patch.metricsEnabled = parseBool('--metrics', opts.metrics);
      if (opts.metricsToken !== undefined) patch.prometheusAuthToken = opts.metricsToken; // '' removes it server-side
      if (opts.publicUrl !== undefined) patch.publicUrl = opts.publicUrl;
      if (opts.requireMfa !== undefined) patch.requireMfa = parseBool('--require-mfa', opts.requireMfa);
      if (opts.defaultLanguage !== undefined) patch.defaultLanguage = opts.defaultLanguage;
      if (opts.traceContentRetentionHours !== undefined) {
        if (!/^\d+$/.test(opts.traceContentRetentionHours)) {
          console.error(chalk.red(`Error: --trace-content-retention-hours must be a non-negative integer (got "${opts.traceContentRetentionHours}")`));
          process.exit(1);
        }
        patch.traceContentRetentionHours = parseInt(opts.traceContentRetentionHours, 10);
      }

      try {
        if (opts.usageRetentionDays !== undefined || opts.usageRetentionMaxMb !== undefined) {
          // Sub-fields are independent; merge over the current policy so setting
          // one flag doesn't wipe out the other.
          const current = await api<Settings>('GET', '/api/settings');
          const usageRetention: UsageRetentionConfig = { ...(current.usageRetention ?? {}) };
          if (opts.usageRetentionDays !== undefined) {
            if (opts.usageRetentionDays === '') delete usageRetention.maxAgeDays;
            else usageRetention.maxAgeDays = parseRetentionInt('--usage-retention-days', opts.usageRetentionDays);
          }
          if (opts.usageRetentionMaxMb !== undefined) {
            if (opts.usageRetentionMaxMb === '') delete usageRetention.maxSizeMb;
            else usageRetention.maxSizeMb = parseRetentionInt('--usage-retention-max-mb', opts.usageRetentionMaxMb);
          }
          patch.usageRetention = usageRetention;
        }

        if (Object.keys(patch).length === 0) {
          console.log(chalk.yellow('No settings provided. Use --port, --host, --dashboard, --log-level, --metrics, --metrics-token, --public-url, --require-mfa, --usage-retention-days, --usage-retention-max-mb, --trace-content-retention-hours, or --default-language.'));
          return;
        }

        // A stricter retention deletes records and the undo does not bring them back (ROUT-1243): the service
        // asks for confirmDataLoss; here it is given by --yes or after an answer in a terminal.
        try {
          await api<void>('PUT', '/api/settings', opts.yes ? { ...patch, confirmDataLoss: true } : patch);
        } catch (err) {
          if (!(err instanceof ApiError) || err.code !== 'data_loss_unconfirmed') throw err;
          console.error(chalk.yellow(withoutApiConfirmHint(err.message)));
          if (!process.stdin.isTTY) {
            console.error(chalk.red('Pass --yes to confirm. Nothing was changed.'));
            process.exit(1);
          }
          const { ok } = await ask([{ type: 'confirm', name: 'ok', message: 'Delete the records beyond the new limit?', default: false }]) as { ok: boolean };
          if (!ok) return void console.log('Cancelled.');
          await api<void>('PUT', '/api/settings', { ...patch, confirmDataLoss: true });
        }
        console.log(chalk.green('✓ Settings updated.'));
        if (patch.port !== undefined || patch.host !== undefined) {
          console.log(chalk.yellow('Restart the service for --port/--host to take effect.'));
        }
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          console.error(chalk.red('Admin privileges required.'));
        } else {
          console.error(chalk.red(`Error: ${(err as Error).message}`));
        }
        process.exit(1);
      }
    });


  // ── service health ──
  cmd.command('health')
    .description('Show provider health status')
    .option('--json', 'Output as JSON')
    .action(async (opts: { json?: boolean }) => {
      try {
        const { providers: data } = await api<{ providers: Array<{
          modelId: string;
          provider: string;
          status: 'healthy' | 'degraded' | 'unavailable' | 'nodata';
          errorRate?: number;
          toolRequests?: { total: number; errors: number; errorRate: number; status: string } | null;
          p95LatencyMs?: number | null;
          requestsLastHour?: number;
          lastSuccessAt?: string | null;
        }> }>('GET', '/api/health/providers');

        if (opts.json) { console.log(JSON.stringify(data, null, 2)); return; }

        if (data.length === 0) {
          console.log(chalk.yellow('No provider health data available.'));
          return;
        }

        const table = new Table({
          head: ['Model', 'Provider', 'Status', 'Error rate', 'Tool error rate', 'P95 latency', 'Req/hr', 'Last success'].map(h => chalk.cyan(h)),
        });

        for (const p of data) {
          const status = p.status === 'healthy'
            ? chalk.green(p.status)
            : p.status === 'degraded'
              ? chalk.yellow(p.status)
              : p.status === 'nodata'
                ? chalk.gray('no data')
                : chalk.red(p.status);
          table.push([
            p.modelId,
            p.provider,
            status,
            p.errorRate != null ? `${(p.errorRate * 100).toFixed(1)}%` : chalk.gray('—'),
            // Requests with tools in the window; null = no such request (no data), not a 0% rate (ROUT-1128).
            p.toolRequests ? `${(p.toolRequests.errorRate * 100).toFixed(1)}%` : chalk.gray('no data'),
            p.p95LatencyMs != null ? `${p.p95LatencyMs}ms` : chalk.gray('—'),
            p.requestsLastHour ?? chalk.gray('—'),
            p.lastSuccessAt ? new Date(p.lastSuccessAt).toLocaleString() : chalk.gray('—'),
          ]);
        }
        console.log(table.toString());
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  // ── service metrics ──
  cmd.command('metrics')
    .description('Show Prometheus metrics summary')
    .option('--raw', 'Print raw Prometheus text output')
    .option('--token <token>', 'Prometheus Bearer token (default: $ROUTERLY_METRICS_TOKEN, else the account token)')
    .addHelpText('after', `
Examples:
  # Raw Prometheus text, authenticated with the metrics token (as a scraper would)
  routerly service metrics --raw --token "$ROUTERLY_METRICS_TOKEN"
`)
    .action(async (opts: { raw?: boolean; token?: string }) => {
      try {
        const account = await requireAccount();
        const url = `${account.serverUrl.replace(/\/$/, '')}/metrics`;
        const res = await fetch(url, {
          headers: { Authorization: `Bearer ${opts.token ?? process.env['ROUTERLY_METRICS_TOKEN'] ?? account.token}` },
        });
        if (!res.ok) {
          console.error(chalk.red(`Error: ${res.statusText}`));
          process.exit(1);
        }
        const text = await res.text();

        if (opts.raw) {
          console.log(text);
          return;
        }

        // Parse Prometheus text: extract non-comment, non-empty lines with a value
        const counters: Array<{ name: string; value: string }> = [];
        for (const line of text.split('\n')) {
          if (!line || line.startsWith('#')) continue;
          const spaceIdx = line.lastIndexOf(' ');
          if (spaceIdx === -1) continue;
          const name = line.slice(0, spaceIdx).trim();
          const value = line.slice(spaceIdx + 1).trim();
          if (name && value && !isNaN(Number(value))) {
            counters.push({ name, value });
          }
        }

        if (counters.length === 0) {
          console.log(chalk.yellow('No metrics available.'));
          return;
        }

        const table = new Table({
          head: ['Metric', 'Value'].map(h => chalk.cyan(h)),
        });
        for (const c of counters) {
          table.push([c.name, c.value]);
        }
        console.log(table.toString());
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  return cmd;
}
