import { readFileSync } from 'node:fs';
import { Command } from 'commander';
import chalk from 'chalk';
import Table from 'cli-table3';
import { api, ApiError } from '../api.js';
import { SSO_PROVIDER_TYPES, SSO_TYPE_GROUPS, ssoTypeOf, isDeviceLoginOn, type SsoProviderView } from '@routerly/shared';

// `routerly sso`: sign-in systems (OIDC / OAuth 2.0 identity providers, LDAP directories) and the mapping of their groups to roles and routers.
// Same names and fields as the API (`/api/sso/providers`) and the dashboard (Settings > Access).

const fail = (err: unknown): never => {
  console.error(chalk.red(err instanceof ApiError ? `Error: ${err.message}` : `Error: ${(err as Error).message}`));
  process.exit(1);
};

const kebab = (k: string) => k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
const fieldKeys = [...new Set(SSO_PROVIDER_TYPES.flatMap((t) => t.fields.map((f) => f.key)))];

type Opts = Record<string, string | boolean | undefined> & { type?: string; label?: string; clientId?: string; clientSecret?: string; groupsClaim?: string; scopes?: string; defaultRole?: string | false; sessionMaxHours?: string; deviceLogin?: string; json?: boolean };

/** The type's fields given as options (`--tenant-id ...`), or `--param key=value`. Only keys that were given. */
function paramsFrom(o: Opts, extra: string[] = []): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of fieldKeys) if (typeof o[k] === 'string') out[k] = o[k] as string;
  for (const e of extra) { const i = e.indexOf('='); if (i < 1) fail(new Error(`Invalid --param "${e}". Expected key=value.`)); out[e.slice(0, i)] = e.slice(i + 1); }
  // A PEM certificate does not fit on a command line: `@file` reads it.
  if (out['caCertificate']?.startsWith('@')) {
    try { out['caCertificate'] = readFileSync(out['caCertificate'].slice(1), 'utf8'); } catch (err) { fail(err); }
  }
  return out;
}
const collect = (v: string, prev: string[] = []) => [...prev, v];

function withFieldOptions(c: Command): Command {
  for (const k of fieldKeys) c.option(`--${kebab(k)} <value>`, `Type field "${k}"${k === 'caCertificate' ? ', PEM text or @file' : ''} (see: routerly sso types)`);
  return c.option('--param <key=value>', 'Type field by name (repeatable)', collect);
}

function hours(v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!(Number.isInteger(n) && n >= 1 && n <= 720)) fail(new Error('--session-max-hours must be a whole number from 1 to 720'));
  return n;
}

function onOff(v: string | undefined): boolean | undefined {
  if (v === undefined) return undefined;
  if (v !== 'on' && v !== 'off') fail(new Error('--device-login must be on or off'));
  return v === 'on';
}

const stateText = (p: SsoProviderView) => (p.enabled ? chalk.green('enabled') : chalk.yellow('disabled'));
const testText = (p: SsoProviderView) => (!p.lastTest ? chalk.gray('never') : p.lastTest.ok ? chalk.green(`ok ${p.lastTest.at.slice(0, 16).replace('T', ' ')}`) : chalk.red(`failed ${p.lastTest.at.slice(0, 16).replace('T', ' ')}`));

function describeProvider(p: SsoProviderView): void {
  const d = ssoTypeOf(p.type);
  console.log(`${chalk.bold(p.label)} (${p.id}) ${stateText(p)}`);
  console.log(`${chalk.cyan('Type')}          ${d?.name ?? p.type}`);
  // LDAP: the client id and secret are the bind DN and bind password, and there is no redirect.
  const ldap = d?.protocol === 'ldap';
  for (const [k, v] of Object.entries(p.params)) console.log(`${chalk.cyan(k.padEnd(13))} ${k === 'caCertificate' ? 'set' : v}`);
  console.log(`${chalk.cyan((ldap ? 'Bind DN' : 'Client ID').padEnd(13))} ${p.clientId}`);
  console.log(`${chalk.cyan((ldap ? 'Bind password' : 'Client secret').padEnd(13))} ${p.clientSecretSet ? 'set' : chalk.gray(ldap ? 'not set' : 'none (public client, PKCE)')}`);
  if (!p.params['groupBaseDn']) console.log(`${chalk.cyan('Groups')}        ${p.groupsClaim ?? d?.defaultGroupsClaim ?? 'groups'}`);
  console.log(`${chalk.cyan('Default role')}  ${p.defaultRoleId ?? chalk.gray('none (users with no mapped group are refused)')}`);
  console.log(`${chalk.cyan('Session')}       ${p.sessionMaxHours ?? 12} h after the ${ldap ? 'directory' : 'identity provider'} login, then sign in again`);
  console.log(`${chalk.cyan('Device login')}  ${isDeviceLoginOn(p) ? 'on (routerly auth login --sso --device)' : chalk.gray('off')}`);
  console.log(`${chalk.cyan('Last test')}     ${testText(p)}${p.lastTest ? chalk.gray(`  ${p.lastTest.message}`) : ''}`);
  console.log(`${chalk.cyan('Accounts')}      ${p.linkedAccounts}`);
  if (!ldap) console.log(`${chalk.cyan('Redirect URI')}  ${p.redirectUri}  ${chalk.gray('(register it at the identity provider)')}`);
  if (!ldap && p.publicUrlWarning) console.log(chalk.yellow('Warning: the redirect URI uses localhost. Set the public URL first: routerly service configure --public-url https://routerly.example.com'));
  if (p.mappings.length === 0) { console.log(chalk.gray('\nNo group mapping.')); return; }
  const table = new Table({ head: ['IdP group', 'Role', 'Routers'].map((h) => chalk.cyan(h)) });
  for (const m of p.mappings) table.push([m.group, m.roleId, m.routerIds.join(', ') || chalk.gray('all routers')]);
  console.log('\n' + table.toString());
}

export function makeSsoCommand(): Command {
  const cmd = new Command('sso').description('Single sign-on: sign-in systems (OIDC, OAuth 2.0, LDAP) and group mapping to roles and routers');
  const url = (id: string) => `/api/sso/providers/${encodeURIComponent(id)}`;

  cmd.command('types')
    .description('List the provider types and the fields each one needs')
    .option('--json', 'Output raw JSON')
    .action((o: { json?: boolean }) => {
      if (o.json) return void console.log(JSON.stringify(SSO_PROVIDER_TYPES, null, 2));
      const table = new Table({ head: ['Type', 'Name', 'Protocol', 'Fields (* required)', 'Groups'].map((h) => chalk.cyan(h)) });
      for (const g of SSO_TYPE_GROUPS) for (const t of SSO_PROVIDER_TYPES.filter((x) => x.group === g)) {
        table.push([t.type, t.name, t.protocol, t.fields.map((f) => `--${kebab(f.key)}${f.required && !f.default ? '*' : ''}`).join(' ') || '-', t.defaultGroupsClaim]);
      }
      console.log(table.toString());
      console.log(chalk.gray('\nroutery sso add <id> --type <type> --client-id <id> [--client-secret <secret>] [fields]'.replace('routery', 'routerly')));
    });

  cmd.command('list')
    .description('List the sign-in systems')
    .option('--json', 'Output raw JSON')
    .action(async (o: { json?: boolean }) => {
      try {
        const list = await api<SsoProviderView[]>('GET', '/api/sso/providers');
        if (o.json) return void console.log(JSON.stringify(list, null, 2));
        if (!list.length) return void console.log(chalk.yellow('No sign-in system configured. Add one: routerly sso add <id> --type oidc ...  (types: routerly sso types)'));
        const table = new Table({ head: ['ID', 'Name', 'Type', 'State', 'Accounts', 'Last test'].map((h) => chalk.cyan(h)) });
        for (const p of list) table.push([p.id, p.label, ssoTypeOf(p.type)?.name ?? p.type, stateText(p), p.linkedAccounts, testText(p)]);
        console.log(table.toString());
      } catch (err) { fail(err); }
    });

  cmd.command('show <id>')
    .description('Show a sign-in system and its group mapping')
    .option('--json', 'Output raw JSON')
    .action(async (id: string, o: { json?: boolean }) => {
      try {
        const p = await api<SsoProviderView>('GET', url(id));
        if (o.json) return void console.log(JSON.stringify(p, null, 2));
        describeProvider(p);
      } catch (err) { fail(err); }
    });

  const common = (c: Command) => withFieldOptions(c)
    .option('--label <name>', 'Name shown on the login button')
    .option('--client-id <id>', 'Client id registered at the identity provider (LDAP: bind DN)')
    .option('--client-secret <secret>', 'Client secret; empty string removes it (LDAP: bind password)')
    .option('--groups-claim <name>', 'Claim (or userinfo field) that lists the groups')
    .option('--scopes <scopes>', 'Scopes, space separated (default depends on the type)')
    .option('--default-role <role>', 'Role for users with no mapped group')
    .option('--no-default-role', 'Refuse users with no mapped group')
    .option('--session-max-hours <hours>', 'Hours a session can be refreshed after the identity provider login (1-720, default 12)')
    .option('--device-login <on|off>', 'Command line sign-in without a local browser (default off)');

  common(cmd.command('add <id>').description('Add a sign-in system (disabled until you enable it)')
    .requiredOption('--type <type>', `Provider type: ${SSO_PROVIDER_TYPES.map((t) => t.type).join(', ')}`)
    .option('--enable', 'Turn it on right away')
    .option('--json', 'Output raw JSON')
    .addHelpText('after', `
Examples:
  routerly sso add corp-kc --type keycloak --server-url https://sso.example.com --realm corp --client-id routerly --client-secret s3cret
  routerly sso add entra --type microsoft --tenant-id 11111111-2222-3333-4444-555555555555 --client-id <app-id> --client-secret <secret>
  routerly sso add google --type google --allowed-domains example.com --client-id <id> --client-secret <secret>
  routerly sso add gh --type github --client-id <id> --client-secret <secret>
  routerly sso add dir --type ldap --server-url ldaps://ldap.example.com --base-dn dc=example,dc=com --client-id cn=svc,dc=example,dc=com --client-secret <bind password> --ca-certificate @ca.pem

Then: routerly sso test <id>, routerly sso map add <id> <group> --role <role>, routerly sso enable <id>.
Redirect types: register the redirect URI shown by "routerly sso show <id>" at the identity provider.
`))
    .action(async (id: string, o: Opts & { enable?: boolean }) => {
      try {
        if (!o.clientId) fail(new Error('--client-id is required'));
        const body = {
          id, type: o.type, label: o.label ?? ssoTypeOf(o.type!)?.name ?? id, params: paramsFrom(o, (o['param'] as unknown as string[] | undefined) ?? []), clientId: o.clientId,
          ...(o.clientSecret ? { clientSecret: o.clientSecret } : {}), ...(o.groupsClaim ? { groupsClaim: o.groupsClaim } : {}), ...(o.scopes ? { scopes: o.scopes } : {}),
          ...(typeof o.defaultRole === 'string' ? { defaultRoleId: o.defaultRole } : {}), ...(hours(o.sessionMaxHours) ? { sessionMaxHours: hours(o.sessionMaxHours) } : {}),
          ...(onOff(o.deviceLogin) ? { deviceLogin: true } : {}),
          ...(o.enable ? { enabled: true } : {}),
        };
        const p = await api<SsoProviderView>('POST', '/api/sso/providers', body);
        if (o.json) return void console.log(JSON.stringify(p, null, 2));
        console.log(chalk.green(`✓ Sign-in system "${p.id}" added${p.enabled ? '' : ' (disabled)'}.`));
        const redirect = ssoTypeOf(p.type)?.protocol !== 'ldap';
        if (redirect) console.log(chalk.gray(`  Redirect URI to register at the identity provider: ${p.redirectUri}`));
        if (redirect && p.publicUrlWarning) console.log(chalk.yellow('  Warning: this address uses localhost. Set the public URL first: routerly service configure --public-url https://routerly.example.com'));
      } catch (err) { fail(err); }
    });

  common(cmd.command('set <id>').description('Change a sign-in system (only the options given change)')
    .option('--enable', 'Turn it on').option('--disable', 'Turn it off')
    .option('--json', 'Output raw JSON')
    .addHelpText('after', `
Examples:
  routerly sso set entra --label "Microsoft" --default-role viewer
  routerly sso set corp-kc --groups-claim roles --session-max-hours 8
  routerly sso set corp-kc --enable
  routerly sso set corp-kc --device-login on

The identity fields (issuer, tenant, endpoints) are locked while accounts are linked: add a new system instead.
`))
    .action(async (id: string, o: Opts & { enable?: boolean; disable?: boolean }) => {
      if (o.enable && o.disable) fail(new Error('--enable and --disable cannot be used together'));
      try {
        const params = paramsFrom(o, (o['param'] as unknown as string[] | undefined) ?? []);
        const body = {
          ...(o.label !== undefined ? { label: o.label } : {}), ...(o.clientId !== undefined ? { clientId: o.clientId } : {}),
          ...(o.clientSecret !== undefined ? { clientSecret: o.clientSecret } : {}), ...(o.groupsClaim !== undefined ? { groupsClaim: o.groupsClaim } : {}),
          ...(o.scopes !== undefined ? { scopes: o.scopes } : {}),
          ...(o.defaultRole === false ? { defaultRoleId: null } : typeof o.defaultRole === 'string' ? { defaultRoleId: o.defaultRole } : {}),
          ...(hours(o.sessionMaxHours) ? { sessionMaxHours: hours(o.sessionMaxHours) } : {}),
          ...(Object.keys(params).length ? { params } : {}),
          ...(o.deviceLogin !== undefined ? { deviceLogin: onOff(o.deviceLogin) } : {}),
          ...(o.enable ? { enabled: true } : o.disable ? { enabled: false } : {}),
        };
        if (!Object.keys(body).length) fail(new Error('Nothing to change. Pass at least one option.'));
        const p = await api<SsoProviderView>('PATCH', url(id), body);
        if (o.json) return void console.log(JSON.stringify(p, null, 2));
        console.log(chalk.green(`✓ Sign-in system "${p.id}" saved (${p.enabled ? 'enabled' : 'disabled'}).`));
      } catch (err) { fail(err); }
    });

  for (const [name, enabled] of [['enable', true], ['disable', false]] as const) {
    cmd.command(`${name} <id>`).description(`Turn a sign-in system ${enabled ? 'on' : 'off'}`)
      .action(async (id: string) => {
        try {
          await api('PATCH', url(id), { enabled });
          console.log(chalk.green(`✓ Sign-in system "${id}" ${enabled ? 'enabled' : 'disabled'}.`));
        } catch (err) { fail(err); }
      });
  }

  cmd.command('remove <id>')
    .description('Delete a sign-in system: its linked accounts are suspended')
    .option('--yes', 'Do not ask for confirmation')
    .action(async (id: string, o: { yes?: boolean }) => {
      try {
        const p = await api<SsoProviderView>('GET', url(id));
        if (!o.yes) {
          console.error(chalk.yellow(`"${p.label}" has ${p.linkedAccounts} linked account(s): they will be suspended. Run again with --yes to delete it.`));
          process.exit(1);
        }
        await api('DELETE', url(id));
        console.log(chalk.green(`✓ Sign-in system "${id}" deleted${p.linkedAccounts ? `; ${p.linkedAccounts} account(s) suspended` : ''}.`));
      } catch (err) { fail(err); }
    });

  cmd.command('test <id>')
    .description('Check that the identity provider answers (OIDC: discovery document; OAuth 2.0 and GitHub: reachability only; LDAP: bind and base DN). The result is saved.')
    .action(async (id: string) => {
      try {
        const r = await api<{ ok: boolean; message: string }>('POST', `${url(id)}/test`, {});
        if (!r.ok) { console.error(chalk.red(`✗ ${r.message}`)); process.exit(1); }
        console.log(chalk.green(`✓ ${r.message}`));
      } catch (err) { fail(err); }
    });

  const map = cmd.command('map').description('Map identity provider groups to a role and routers (per sign-in system)');

  map.command('add <id> <group>')
    .description('Add or replace the rule of an IdP group')
    .requiredOption('--role <role>', 'Role given to the members')
    .option('--router <id...>', 'Routers the members can reach (default: all routers)')
    .addHelpText('after', `
Rules are checked in the order they were added: the first match gives the role, all matches together give the routers.
The group is what the type reports: a group, a Google Workspace domain, a GitHub org or "org/team".

Examples:
  routerly sso map add corp-kc platform-admins --role admin
  routerly sso map add corp-kc team-support --role operator --router support
`)
    .action(async (id: string, group: string, o: { role: string; router?: string[] }) => {
      try {
        const cur = await api<SsoProviderView>('GET', url(id));
        await api('PATCH', url(id), { mappings: [...cur.mappings.filter((m) => m.group !== group), { group, roleId: o.role, routerIds: o.router ?? [] }] });
        console.log(chalk.green(`✓ ${id}: group "${group}" → role ${o.role}, ${o.router?.length ? `routers ${o.router.join(', ')}` : 'all routers'}.`));
      } catch (err) { fail(err); }
    });

  map.command('remove <id> <group>')
    .description('Remove the rule of an IdP group')
    .action(async (id: string, group: string) => {
      try {
        const cur = await api<SsoProviderView>('GET', url(id));
        if (!cur.mappings.some((m) => m.group === group)) fail(new Error(`no rule for group "${group}"`));
        await api('PATCH', url(id), { mappings: cur.mappings.filter((m) => m.group !== group) });
        console.log(chalk.green(`✓ Rule for "${group}" removed. Existing accounts keep their role until their next login.`));
      } catch (err) { fail(err); }
    });

  return cmd;
}
