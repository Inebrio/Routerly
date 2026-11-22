import { Command } from 'commander';
import chalk from 'chalk';
import Table from 'cli-table3';
import { api } from '../api.js';
import type { SsoGroupMapping } from '@routerly/shared';

interface SsoView {
  enabled: boolean;
  issuer: string;
  clientId: string;
  clientSecretSet: boolean;
  groupsClaim: string;
  defaultRoleId?: string;
  mappings: SsoGroupMapping[];
  redirectUri: string;
  sessionMaxHours: number;
  /** The redirect URI points at localhost but the caller is not on the service machine. */
  publicUrlWarning?: boolean;
}

/** The PUT takes the whole config: read it, change one thing, write it back (the secret is kept when omitted). */
async function update(change: (c: Omit<SsoView, 'clientSecretSet' | 'redirectUri' | 'publicUrlWarning'>) => object): Promise<SsoView> {
  const { clientSecretSet: _s, redirectUri: _r, publicUrlWarning: _w, ...base } = await api<SsoView>('GET', '/api/sso/config');
  return api<SsoView>('PUT', '/api/sso/config', change(base));
}

const fail = (err: unknown): never => {
  console.error(chalk.red(`Error: ${(err as Error).message}`));
  process.exit(1);
};

export function makeSsoCommand(): Command {
  const cmd = new Command('sso').description('Single sign-on (OIDC): identity provider and group mapping to roles and routers');

  cmd.command('show')
    .description('Show the single sign-on configuration and the group mapping')
    .addHelpText('after', `
Examples:
  routerly sso show
`)
    .action(async () => {
      try {
        const c = await api<SsoView>('GET', '/api/sso/config');
        console.log(`${chalk.cyan('Status')}        ${c.enabled ? chalk.green('enabled') : chalk.yellow('disabled')}`);
        console.log(`${chalk.cyan('Issuer')}        ${c.issuer || chalk.gray('(not set)')}`);
        console.log(`${chalk.cyan('Client ID')}     ${c.clientId || chalk.gray('(not set)')}`);
        console.log(`${chalk.cyan('Client secret')} ${c.clientSecretSet ? 'set' : chalk.gray('none (public client, PKCE)')}`);
        console.log(`${chalk.cyan('Groups claim')}  ${c.groupsClaim}`);
        console.log(`${chalk.cyan('Default role')}  ${c.defaultRoleId ?? chalk.gray('none (users with no mapped group are refused)')}`);
        console.log(`${chalk.cyan('Session')}       ${c.sessionMaxHours} h after the identity provider login, then sign in again`);
        console.log(`${chalk.cyan('Redirect URI')}  ${c.redirectUri}  ${chalk.gray('(register it at the identity provider)')}`);
        if (c.publicUrlWarning) console.log(chalk.yellow('Warning: the redirect URI uses localhost. Set the public URL first: routerly service configure --public-url https://routerly.example.com'));
        if (c.mappings.length === 0) { console.log(chalk.gray('\nNo group mapping.')); return; }
        const table = new Table({ head: ['IdP group', 'Role', 'Routers'].map(h => chalk.cyan(h)) });
        for (const m of c.mappings) table.push([m.group, m.roleId, m.routerIds.join(', ') || chalk.gray('all routers')]);
        console.log('\n' + table.toString());
      } catch (err) { fail(err); }
    });

  cmd.command('set')
    .description('Set the identity provider (only the options given change)')
    .addHelpText('after', `
Examples:
  routerly sso set --issuer https://idp.example.com/realms/corp --client-id routerly --client-secret s3cret
  routerly sso set --groups-claim roles --default-role viewer
  routerly sso set --session-max-hours 8
  routerly sso set --enable
  routerly sso set --no-default-role

Note: the groups must be in the ID token (claim "groups" by default).
`)
    .option('--issuer <url>', 'Issuer URL (the discovery document must be reachable)')
    .option('--client-id <id>', 'OIDC client id')
    .option('--client-secret <secret>', 'OIDC client secret; empty string removes it')
    .option('--groups-claim <name>', 'ID token claim that lists the groups')
    .option('--default-role <role>', 'Role for users with no mapped group')
    .option('--no-default-role', 'Refuse users with no mapped group')
    .option('--session-max-hours <hours>', 'Hours a session can be refreshed after the identity provider login (1-720, default 12)')
    .option('--enable', 'Turn single sign-on on')
    .option('--disable', 'Turn single sign-on off')
    .action(async (o: { issuer?: string; clientId?: string; clientSecret?: string; groupsClaim?: string; defaultRole?: string | false; sessionMaxHours?: string; enable?: boolean; disable?: boolean }) => {
      if (o.enable && o.disable) { console.error(chalk.red('Error: --enable and --disable cannot be used together')); process.exit(1); }
      const hours = o.sessionMaxHours === undefined ? undefined : Number(o.sessionMaxHours);
      if (hours !== undefined && !(Number.isInteger(hours) && hours >= 1 && hours <= 720)) { console.error(chalk.red('Error: --session-max-hours must be a whole number from 1 to 720')); process.exit(1); }
      try {
        const saved = await update(c => {
          const { defaultRoleId: oldDefault, ...rest } = c;
          const defaultRoleId = o.defaultRole === false ? undefined : (o.defaultRole ?? oldDefault);
          return {
            ...rest,
            ...(o.issuer !== undefined ? { issuer: o.issuer } : {}),
            ...(o.clientId !== undefined ? { clientId: o.clientId } : {}),
            ...(o.clientSecret !== undefined ? { clientSecret: o.clientSecret } : {}),
            ...(o.groupsClaim !== undefined ? { groupsClaim: o.groupsClaim } : {}),
            ...(hours !== undefined ? { sessionMaxHours: hours } : {}),
            ...(defaultRoleId ? { defaultRoleId } : {}),
            ...(o.enable ? { enabled: true } : o.disable ? { enabled: false } : {}),
          };
        });
        console.log(chalk.green(`✓ Single sign-on ${saved.enabled ? 'enabled' : 'saved (disabled)'}.`));
        console.log(chalk.gray(`  Redirect URI to register at the identity provider: ${saved.redirectUri}`));
        if (saved.publicUrlWarning) console.log(chalk.yellow('  Warning: this address uses localhost. Set the public URL first: routerly service configure --public-url https://routerly.example.com'));
      } catch (err) { fail(err); }
    });

  cmd.command('test')
    .description('Check that the identity provider answers with a valid discovery document')
    .option('--issuer <url>', 'Issuer to test (default: the configured one)')
    .action(async (o: { issuer?: string }) => {
      try {
        const r = await api<{ issuer: string; authorizationEndpoint: string }>('POST', '/api/sso/test', o.issuer ? { issuer: o.issuer } : {});
        console.log(chalk.green(`✓ ${r.issuer} answers (authorization endpoint ${r.authorizationEndpoint})`));
      } catch (err) { fail(err); }
    });

  const map = cmd.command('map').description('Map identity provider groups to a role and routers');

  map.command('add <group>')
    .description('Add or replace the rule of an IdP group')
    .requiredOption('--role <role>', 'Role given to the members')
    .option('--router <id...>', 'Routers the members can reach (default: all routers)')
    .addHelpText('after', `
Rules are checked in the order they were added: the first match gives the role, all matches together give the routers.

Examples:
  routerly sso map add platform-admins --role admin
  routerly sso map add team-support --role operator --router support
`)
    .action(async (group: string, o: { role: string; router?: string[] }) => {
      try {
        await update(c => ({ ...c, mappings: [...c.mappings.filter(m => m.group !== group), { group, roleId: o.role, routerIds: o.router ?? [] }] }));
        console.log(chalk.green(`✓ Group "${group}" → role ${o.role}, ${o.router?.length ? `routers ${o.router.join(', ')}` : 'all routers'}.`));
      } catch (err) { fail(err); }
    });

  map.command('remove <group>')
    .description('Remove the rule of an IdP group')
    .action(async (group: string) => {
      try {
        const cur = await api<SsoView>('GET', '/api/sso/config');
        if (!cur.mappings.some(m => m.group === group)) { console.error(chalk.red(`Error: no rule for group "${group}"`)); process.exit(1); }
        await update(c => ({ ...c, mappings: c.mappings.filter(m => m.group !== group) }));
        console.log(chalk.green(`✓ Rule for "${group}" removed. Existing accounts keep their role until their next login.`));
      } catch (err) { fail(err); }
    });

  return cmd;
}
