import { Command } from 'commander';
import chalk from 'chalk';
import { api, ApiError, trySilentRefresh } from '../api.js';
import { getCurrentAccount, getHomeInfo } from '../store.js';
import type { Settings } from '@routerly/shared';
import { LOOPBACK_HINT } from './clients.js';

type ClientsRes = { clients: { baseUrl: string }[]; baseUrlSource?: 'publicUrl' | 'request'; baseUrlLoopback?: boolean };

/** Effective gateway address as the service resolves it; null when the route does not answer. */
async function gatewayOf() {
  try {
    const r = await api<ClientsRes>('GET', '/api/clients');
    const url = r.clients[0]?.baseUrl;
    return url ? { url: url.replace(/\/$/, ''), source: r.baseUrlSource ?? 'request', loopback: r.baseUrlLoopback ?? false } : null;
  } catch {
    return null;
  }
}

export function formatUptime(seconds: number): string {
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}h ${m}m` : m > 0 ? `${m}m ${s}s` : `${s}s`;
}

interface SystemInfo {
  version: string;
  uptimeSeconds: number;
  nodeVersion: string;
  /** Effective bind address (ROUTERLY_PORT wins over settings.json); absent on older services. */
  host?: string;
  port?: number;
}

export function makeStatusCommand(): Command {
  return new Command('status')
    .description('Show current session, service URL, dashboard address and health')
    .option('--json', 'Print output as JSON (useful for scripting)')
    .addHelpText('after', `
Examples:
  # Quick overview of the active account and service
  routerly status

  # Machine-readable output
  routerly status --json
`)
    .action(async (opts: { json?: boolean }) => {
      // Renew an expired/expiring access token first, as every other command does (ROUT-500).
      const stored = await getCurrentAccount();
      // It fails only when the account file cannot be saved: the session is then intact, not over.
      let notRenewed = false;
      const account = stored
        ? await trySilentRefresh(stored).catch((err: Error) => { notRenewed = true; console.error(chalk.red(err.message)); return stored; })
        : stored;

      // ── JSON output path ────────────────────────────────────────────────
      if (opts.json) {
        if (!account) {
          console.log(JSON.stringify({ loggedIn: false, home: getHomeInfo().home }, null, 2));
          return;
        }

        const expired = account.expiresAt < Date.now();
        const base = {
          loggedIn: true,
          home: getHomeInfo().home,
          account: {
            alias: account.alias,
            email: account.email,
            role: account.role ?? null,
            serverUrl: account.serverUrl,
            tokenValid: !expired,
            tokenExpiresAt: new Date(account.expiresAt).toISOString(),
          },
          service: null as unknown,
        };

        if (!expired) {
          try {
            const [info, settings, models, routers, gw] = await Promise.all([
              api<SystemInfo>('GET', '/api/system/info').catch(() => null),
              api<Settings>('GET', '/api/settings').catch(() => null),
              api<unknown[]>('GET', '/api/models').catch(() => null),
              api<unknown[]>('GET', '/api/routers').catch(() => null),
              gatewayOf(),
            ]);

            base.service = {
              reachable: info !== null,
              version: info?.version ?? null,
              uptimeSeconds: info?.uptimeSeconds ?? null,
              host: info?.host ?? null,
              port: info?.port ?? null,
              listeningAddr: info?.port ? `${info.host ?? '0.0.0.0'}:${info.port}` : null,
              dashboardEnabled: settings?.dashboardEnabled ?? null,
              dashboardUrl: settings?.dashboardEnabled ? `${account.serverUrl}/dashboard/` : null,
              publicUrl: settings?.publicUrl ?? null,
              gatewayUrl: gw?.url ?? null,
              gatewayUrlSource: gw?.source ?? null,
              gatewayUrlLoopback: gw?.loopback ?? null,
              logLevel: settings?.logLevel ?? null,
              modelCount: models?.length ?? null,
              routerCount: routers?.length ?? null,
            };
          } catch {
            base.service = { reachable: false };
          }
        }

        console.log(JSON.stringify(base, null, 2));
        return;
      }

      // ── Human-readable output path ──────────────────────────────────────
      console.log(chalk.bold('\nRouterly status\n'));

      const homeInfo = getHomeInfo();
      if (homeInfo.overridden) console.log(`  ${chalk.cyan('Home:')}          ${homeInfo.home}  (ROUTERLY_HOME)`);

      if (!account) {
        console.log(`  ${chalk.cyan('Session:')}       ${chalk.yellow('not logged in')}  (run: routerly auth login)`);
        console.log();
        return;
      }

      const expired = account.expiresAt < Date.now();
      const expiryStr = expired
        ? chalk.red('expired')
        : new Date(account.expiresAt).toLocaleString();

      console.log(`  ${chalk.cyan('Account:')}       ${chalk.bold(account.alias)}  (${account.email}${account.role ? `, role: ${account.role}` : ''})`);
      console.log(`  ${chalk.cyan('Server URL:')}    ${account.serverUrl}`);
      console.log(`  ${chalk.cyan('Token:')}         ${expired ? chalk.red('expired') : chalk.green('valid')}  — expires ${expiryStr}`);

      if (expired) {
        console.log(chalk.yellow(notRenewed
          ? '\n  The token is renewed once the account file can be saved.'
          : '\n  Session expired. Run: routerly auth login'));
        console.log();
        return;
      }

      // ── Server health + settings ────────────────────────────────────────
      try {
        const [info, settings, models, routers, gw] = await Promise.all([
          api<SystemInfo>('GET', '/api/system/info').catch(() => null),
          api<Settings>('GET', '/api/settings').catch(() => null),
          api<unknown[]>('GET', '/api/models').catch(() => null),
          api<unknown[]>('GET', '/api/routers').catch(() => null),
          gatewayOf(),
        ]);

        // Connectivity
        console.log(`  ${chalk.cyan('Reachable:')}     ${info ? chalk.green('yes') : chalk.red('no — server did not respond')}`);

        if (info) {
          const uptimeStr = formatUptime(info.uptimeSeconds);
          console.log(`  ${chalk.cyan('Version:')}       ${info.version}`);
          console.log(`  ${chalk.cyan('Uptime:')}        ${uptimeStr}`);
        }

        console.log(`  ${chalk.cyan('Gateway URL:')}   ${gw ? `${gw.url} (${gw.source === 'publicUrl' ? 'configured' : 'detected'})` : chalk.gray('unknown')}`);
        if (gw?.loopback) console.log(chalk.yellow(`  ⚠ ${gw.url} ${LOOPBACK_HINT}`));
        console.log(`  ${chalk.cyan('Listening:')}     ${info?.port ? `${info.host ?? '0.0.0.0'}:${info.port}` : '-'}`);

        if (settings) {
          if (settings.dashboardEnabled) {
            const dashboardUrl = `${account.serverUrl}/dashboard/`;
            console.log(`  ${chalk.cyan('Dashboard:')}     ${chalk.green(dashboardUrl)}`);
          } else {
            console.log(`  ${chalk.cyan('Dashboard:')}     ${chalk.gray('disabled')}`);
          }

          console.log(`  ${chalk.cyan('Log level:')}     ${settings.logLevel}`);
        }

        if (models !== null)   console.log(`  ${chalk.cyan('Models:')}        ${models.length}`);
        if (routers !== null) console.log(`  ${chalk.cyan('Routers:')}      ${routers.length}`);

      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          console.log(`  ${chalk.cyan('Reachable:')}     ${chalk.red('unauthorized — session may have been revoked')}`);
        } else {
          console.log(`  ${chalk.cyan('Reachable:')}     ${chalk.red(`error — ${(err as Error).message}`)}`);
        }
      }

      console.log();
    });
}
