import { Command } from 'commander';
import chalk from 'chalk';
import Table from 'cli-table3';
import {
  listAccounts,
  saveAccount,
  removeAccount,
  renameAccount,
  switchAccount,
  getHomeInfo,
  getCurrentAccount,
  getAccount,
  getDefaultServiceUrl,
  applyRefresh,
  assertSavable,
  newerSession,
  assertAccountFile,
  CliConfigError,
} from '../store.js';
import { apiWith, api, ApiError } from '../api.js';
import { ssoTypeOf, type SsoTypeId } from '@routerly/shared';
import { ask } from '../prompt.js';
import { ssoBrowserLogin } from '../lib/sso-login.js';
import { ssoDeviceLogin, isLocalAddress, looksHeadless, DEVICE_LOGIN_HINT, type DeviceStart } from '../lib/sso-device.js';
import { recoverLocalLogin } from '../lib/local-login.js';

interface LoginResponse {
  token: string;
  /** Permanent refresh token returned at login (also returned, rotated, by /api/auth/refresh) */
  refreshToken?: string;
  user: { id: string; email: string; role: string };
  /** Set on HTTP 202 when the account has 2FA enabled */
  requiresTotp?: boolean;
  userId?: string;
}

interface MeResponse {
  id: string;
  email: string;
  roleId: string;
  language?: string;
  /** Present when the request authenticated with a management API token. */
  tokenExpiresAt?: string;
}

/** Which sign-in system: the one given, the only active one, or (in a terminal) a choice; otherwise an error that lists them. */
async function chooseSsoProvider(serverUrl: string, given: string | undefined, device = false): Promise<{ id?: string; password: boolean }> {
  const cfg = await apiWith<{ providers?: Array<{ id: string; label: string; type: SsoTypeId; deviceLogin?: boolean }> }>({ alias: '', serverUrl, email: '', token: '', expiresAt: 0 }, 'GET', '/api/auth/sso/config');
  const all = cfg.providers ?? [];
  const isPassword = (id: string | undefined) => { const type = all.find((p) => p.id === id)?.type; return !!type && ssoTypeOf(type)?.protocol === 'ldap'; };
  // An unknown or inactive system keeps the browser flow: the server answers why.
  if (given) return { id: given, password: isPassword(given) };
  const list = device ? all.filter((p) => p.deviceLogin) : all;
  if (device && !list.length) throw new Error(all.length ? `No sign-in system allows signing in without a browser on this computer. ${DEVICE_LOGIN_HINT}` : 'Single sign-on is not enabled');
  let id = list.length <= 1 ? list[0]?.id : undefined;
  if (!id && list.length > 1) {
    if (!process.stdin.isTTY) throw new Error(`Several sign-in systems are active: pass --provider <id> (${list.map((p) => p.id).join(', ')})`);
    id = (await ask([{ type: 'select', name: 'id', message: 'Sign in with:', choices: list.map((p) => ({ name: `${p.label} (${p.id})`, value: p.id })) }])).id as string;
  }
  return { ...(id ? { id } : {}), password: isPassword(id) };
}

/** Directory (LDAP) sign-in: user name and password from the options, or asked in a terminal. */
async function ssoPasswordLogin(serverUrl: string, provider: string, username: string | undefined, password: string | undefined): Promise<LoginResponse> {
  if ((!username || !password) && !process.stdin.isTTY) throw new Error(`"${provider}" takes a user name and password: pass --username and --password`);
  if (!username || !password) {
    const answers = await ask([
      ...(!username ? [{ type: 'input', name: 'username', message: 'User name:' }] : []),
      ...(!password ? [{ type: 'password', name: 'password', message: 'Password:', mask: '*' }] : []),
    ]);
    username ??= answers.username as string;
    password ??= answers.password as string;
  }
  return apiWith<LoginResponse>({ alias: '', serverUrl, email: '', token: '', expiresAt: 0 }, 'POST', '/api/auth/sso/login', { provider, username, password });
}

/** Save the account of a finished single sign-on login (browser or device flow) and make it current. */
async function saveSsoSession(res: LoginResponse, serverUrl: string, wantedAlias: string | undefined): Promise<void> {
  let expiresAt = Date.now() + 3600_000;
  try { expiresAt = (JSON.parse(Buffer.from(res.token.split('.')[0]!, 'base64url').toString()) as { exp?: number }).exp ?? expiresAt; } catch { /* keep default */ }
  const alias = wantedAlias ?? res.user.email.split('@')[0]!.toLowerCase().replace(/[^a-z0-9._-]/g, '-');
  await saveAccount({ alias, serverUrl, email: res.user.email, token: res.token, expiresAt, role: res.user.role, ...(res.refreshToken !== undefined ? { refreshToken: res.refreshToken } : {}) });
  await switchAccount(alias);
  console.log(chalk.green(`✓ Logged in as ${chalk.bold(res.user.email)} (role: ${res.user.role}) through single sign-on`));
  console.log(chalk.gray(`  Account saved as "${alias}" → ${serverUrl}`));
}

function printRefreshed(alias: string, expiresAt: number): void {
  console.log(chalk.green(`✓ Token refreshed for "${alias}".`));
  console.log(chalk.gray(`  Expires: ${new Date(expiresAt).toLocaleString()}`));
}

function printDeviceCode(d: DeviceStart): void {
  console.log(`Open this address in a browser, on any device:\n  ${d.verificationUri}`);
  console.log(`and type this code:  ${chalk.bold(d.userCode)}`);
  console.log(chalk.gray('Type it only because you started this command yourself.'));
  if (isLocalAddress(d.verificationUri)) console.log(chalk.yellow('Warning: this address uses localhost and works only on the server. Set the public URL: routerly service configure --public-url https://routerly.example.com'));
  console.log(chalk.gray(`Waiting for the sign-in (the code lasts ${Math.round(d.expiresIn / 60)} minutes)...`));
}

export function makeAuthCommand(): Command {
  const cmd = new Command('auth').description('Manage Routerly server accounts');

  // ── auth login ──────────────────────────────────────────────────────────────
  cmd.command('login')
    .description('Log in to a Routerly server and save the session')
    .addHelpText('after', `
Examples:
  # Interactive login (prompts for email and password)
  routerly auth login

  # Non-interactive login
  routerly auth login --email admin@example.com --password secret

  # Login to a specific server with a custom alias
  routerly auth login --url http://prod.example.com --email admin@example.com --alias prod

  # Single sign-on through the identity provider (opens the browser)
  routerly auth login --sso --url http://prod.example.com
  routerly auth login --sso --device --url https://routerly.example.com

  # LDAP / Active Directory sign-in system (user name and password, asked when not given)
  routerly auth login --sso --provider dir --username ann

  # Login to a staging server
  routerly auth login --url http://staging.example.com --email dev@example.com --alias staging
`)
    .option('--url <url>', 'Server base URL (defaults to URL set during installation)')
    .option('--email <email>', 'Account email')
    .option('--password <password>', 'Account password (with --sso on an LDAP system: the directory password)')
    .option('--alias <alias>', 'Friendly name for this account (default: email address)')
    .option('--token <token>', 'Log in with a management API token (routerly token create) instead of email and password')
    .option('--sso', 'Log in through single sign-on (opens the browser; LDAP systems ask user name and password)')
    .option('--provider <id>', 'With --sso: the sign-in system to use (routerly sso list); asked when several are active')
    .option('--username <name>', 'With --sso on an LDAP system: the directory user name')
    .option('--device', 'With --sso: no browser on this computer (SSH, container, CI): type a code on another device')
    .option('--overwrite', 'Non-interactive login (--email and --password given): replace the saved account when the email or alias already exists')
    .action(async (opts: { url?: string; email?: string; password?: string; alias?: string; token?: string; sso?: boolean; provider?: string; username?: string; device?: boolean; overwrite?: boolean }) => {
      let { email, password } = opts;
      // With both --email and --password the command never prompts (scripts, CI).
      const scripted = Boolean(email && password);
      const defaultUrl = opts.url ?? (await getDefaultServiceUrl()) ?? 'http://localhost:3000';
      const serverUrl = defaultUrl.replace(/\/$/, '');

      if (opts.device && !opts.sso) {
        console.error(chalk.red('Error: --device works only with --sso: routerly auth login --sso --device'));
        process.exit(1);
      }

      if (opts.token) {
        try {
          const me = await apiWith<MeResponse>({ alias: '', serverUrl, email: '', token: opts.token, expiresAt: Date.now() + 60_000 }, 'GET', '/api/me');
          const alias = opts.alias ?? `${me.email.split('@')[0]!.toLowerCase().replace(/[^a-z0-9._-]/g, '-')}-token`;
          const expiresAt = me.tokenExpiresAt ? new Date(me.tokenExpiresAt).getTime() : Date.now() + 365 * 86_400_000;
          await saveAccount({ alias, serverUrl, email: me.email, token: opts.token, expiresAt, role: me.roleId });
          console.log(chalk.green(`✓ Logged in as ${chalk.bold(me.email)} with an API token (expires ${new Date(expiresAt).toLocaleString()})`));
          console.log(chalk.gray(`  Account saved as "${alias}" → ${serverUrl}`));
        } catch (err) {
          console.error(chalk.red(`Login failed: ${err instanceof ApiError || err instanceof CliConfigError ? err.message : `cannot reach server at ${serverUrl}: ${(err as Error).message}`}`));
          process.exit(1);
        }
        return;
      }

      if (opts.sso) {
        try {
          const provider = await chooseSsoProvider(serverUrl, opts.provider, opts.device);
          // A directory system takes the user name and password here: it needs no browser, on this computer or another.
          if (provider.password) {
            if (opts.device) throw new Error('--device is not needed for an LDAP sign-in system: pass --username and --password, or answer the prompts');
            await saveSsoSession(await ssoPasswordLogin(serverUrl, provider.id!, opts.username, password), serverUrl, opts.alias);
            return;
          }
          if (opts.username) throw new Error('--username is only for LDAP sign-in systems: this one signs in through the browser');
          if (opts.device) {
            await saveSsoSession(await ssoDeviceLogin<LoginResponse>(serverUrl, provider.id, printDeviceCode), serverUrl, opts.alias);
            return;
          }
          if (looksHeadless()) console.log(chalk.gray('No browser on this computer? Use: routerly auth login --sso --device'));
          const ticket = await ssoBrowserLogin(serverUrl, provider.id, url => console.log(chalk.gray(`Open this address if the browser does not start:\n  ${url}`)));
          await saveSsoSession(await apiWith<LoginResponse>({ alias: '', serverUrl, email: '', token: '', expiresAt: 0 }, 'POST', '/api/auth/sso/exchange', { ticket }), serverUrl, opts.alias);
        } catch (err) {
          const hint = err instanceof ApiError && err.code === 'sso_device_login_off' ? `. ${DEVICE_LOGIN_HINT}` : '';
          console.error(chalk.red(`Login failed: ${(err as Error).message}${hint}`));
          process.exit(1);
        }
        return;
      }

      // Prompt for missing credentials
      if (!email || !password) {
        const answers = await ask([
          ...(!email ? [{ type: 'input', name: 'email', message: 'Email:' }] : []),
          ...(!password ? [{ type: 'password', name: 'password', message: 'Password:', mask: '*' }] : []),
        ]);
        if (!email) email = answers.email as string;
        if (!password) password = answers.password as string;
      }

      try {
        const fakeAccount = { alias: '', serverUrl, email: email!, token: '', expiresAt: 0 };
        let res = await apiWith<LoginResponse>(fakeAccount, 'POST', '/api/auth/login', { email, password });

        // Handle 2FA challenge (service returns HTTP 202 with requiresTotp: true)
        if (res.requiresTotp) {
          console.log(chalk.yellow('Two-factor authentication required.'));
          const { totpCode } = await ask([{
            type: 'input',
            name: 'totpCode',
            message: 'Enter your 6-digit authenticator code (or backup code):',
          }]);
          res = await apiWith<LoginResponse>(fakeAccount, 'POST', '/api/auth/2fa/verify', { userId: res.userId, token: totpCode as string });
        }

        // Decode expiry from token payload (base64url(json).sig)
        let expiresAt = Date.now() + 24 * 3600_000;
        try {
          const payload = JSON.parse(Buffer.from(res.token.split('.')[0]!, 'base64url').toString()) as { exp?: number };
          if (payload.exp) expiresAt = payload.exp;
        } catch { /* keep default */ }

        const accounts = await listAccounts();
        const existing = new Set(accounts.map(a => a.alias));

        // Helper: next free alias from a base string
        const nextFreeAlias = (base: string) => {
          let candidate = base;
          let counter = 2;
          while (existing.has(candidate)) candidate = `${base}-${counter++}`;
          return candidate;
        };

        const emailBase = email!.split('@')[0]!.toLowerCase().replace(/[^a-z0-9._-]/g, '-');
        const sameEmail = accounts.find(a => a.email === email);

        let alias: string;
        // True only when the user asked to replace a saved account: otherwise an alias that another
        // command took in the meantime is left to it and this account gets the next free one.
        let replace = scripted && Boolean(opts.overwrite);

        // Step 1: check if this email is already in use (regardless of --alias)
        if (scripted && !opts.overwrite && (sameEmail || (opts.alias && existing.has(opts.alias)))) {
          const clash = sameEmail
            ? `email "${email}" is already saved as account "${sameEmail.alias}"`
            : `alias "${opts.alias}" is already in use`;
          console.error(chalk.red(`Login failed: ${clash}. Re-run with --overwrite to replace it, or choose a different --alias.`));
          process.exit(1);
        }

        if (sameEmail && scripted) {
          alias = opts.alias && !existing.has(opts.alias) ? opts.alias : sameEmail.alias;
        } else if (sameEmail) {
          const { action } = await ask([{
            type: 'select',
            name: 'action',
            message: `Email "${email}" is already saved as account "${sameEmail.alias}". What do you want to do?`,
            choices: [
              { name: `Overwrite "${sameEmail.alias}" (refresh token)`, value: 'overwrite' },
              { name: `Add as a new separate account`, value: 'add' },
            ],
          }]);

          if (action === 'overwrite') {
            // Keep the existing alias, ignore any --alias flag
            replace = true;
            alias = sameEmail.alias;
          } else {
            // Add new: resolve alias from --alias or email-base, avoiding conflicts
            const base = opts.alias ?? emailBase;
            alias = existing.has(base) ? nextFreeAlias(base) : base;
          }
        } else if (accounts.length === 0) {
          // First account ever: "default" unless a name was asked for
          alias = opts.alias ?? 'default';
        } else if (opts.alias) {
          // New email, --alias provided: check alias conflict
          if (existing.has(opts.alias) && !scripted) {
            const { action } = await ask([{
              type: 'select',
              name: 'action',
              message: `Alias "${opts.alias}" is already in use. What do you want to do?`,
              choices: [
                { name: `Overwrite "${opts.alias}"`, value: 'overwrite' },
                { name: `Add as new account (alias: "${nextFreeAlias(opts.alias)}")`, value: 'add' },
              ],
            }]);
            replace = action === 'overwrite';
            alias = replace ? opts.alias : nextFreeAlias(opts.alias);
          } else {
            alias = opts.alias;
          }
        } else {
          // New email, no --alias: generate from email
          alias = nextFreeAlias(emailBase);
        }

        alias = await saveAccount({ alias, serverUrl, email: email!, token: res.token, expiresAt, role: res.user.role, ...(res.refreshToken !== undefined ? { refreshToken: res.refreshToken } : {}) }, { keepExisting: !replace });
        await switchAccount(alias);

        console.log(chalk.green(`✓ Logged in as ${chalk.bold(res.user.email)} (role: ${res.user.role})`));
        console.log(chalk.gray(`  Account saved as "${alias}" → ${serverUrl}`));
      } catch (err) {
        if (err instanceof ApiError) {
          console.error(chalk.red(`Login failed: ${err.message}`));
          if (err.code === 'local_login_disabled') console.error(chalk.gray('  Sign in with single sign-on: routerly auth login --sso'));
        } else if (err instanceof CliConfigError) {
          console.error(chalk.red(`Login failed: ${err.message}`));
        } else {
          console.error(chalk.red(`Cannot reach server at ${serverUrl}: ${(err as Error).message}`));
        }
        process.exit(1);
      }
    });

  // ── auth local-login ────────────────────────────────────────────────────────
  const ll = cmd.command('local-login').description('Password login: on, or "only SSO" (single sign-on is the only way in)');
  ll.command('status').description('Show whether the password login is on')
    .action(async () => {
      try {
        const s = await api<{ localLogin: string; canDisable: boolean; reason?: string }>('GET', '/api/auth/local-login');
        console.log(`${chalk.cyan('Password login')} ${s.localLogin === 'enabled' ? chalk.green('on') : chalk.yellow('off (only SSO)')}`);
        if (s.localLogin === 'enabled') console.log(s.canDisable ? chalk.gray('Can be turned off: routerly auth local-login disable') : chalk.gray(`Cannot be turned off yet: ${s.reason}`));
        else console.log(chalk.gray('Emergency recovery, on the service machine: routerly auth local-login enable --recovery'));
      } catch (err) { console.error(chalk.red(`Error: ${(err as Error).message}`)); process.exit(1); }
    });
  ll.command('disable').description('Turn the password login off: only single sign-on can sign in')
    .option('--yes', 'Do not ask for confirmation')
    .action(async (o: { yes?: boolean }) => {
      if (!o.yes) {
        console.error(chalk.yellow('Local accounts (email and password) will no longer be able to sign in; only single sign-on will. If the identity provider fails you can turn it back on from the service machine with: routerly auth local-login enable --recovery. Run again with --yes to confirm.'));
        process.exit(1);
      }
      try {
        await api('PUT', '/api/auth/local-login', { localLogin: 'disabled' });
        console.log(chalk.green('✓ Password login turned off: only single sign-on can sign in.'));
      } catch (err) { console.error(chalk.red(`Error: ${(err as Error).message}`)); process.exit(1); }
    });
  ll.command('enable').description('Turn the password login on')
    .option('--recovery', 'Emergency: edit the service configuration directly (run on the service machine, no login needed)')
    .action(async (o: { recovery?: boolean }) => {
      try {
        if (o.recovery) {
          const r = await recoverLocalLogin();
          console.log(chalk.green(r.backup
            ? `✓ Password login turned on${r.was === 'enabled' ? ' (it already was)' : ''}. Backup: ${r.backup}`
            : `✓ Password login is already on: ${r.file} is empty, so the default applies. Nothing was changed.`));
          return;
        }
        await api('PUT', '/api/auth/local-login', { localLogin: 'enabled' });
        console.log(chalk.green('✓ Password login turned on.'));
      } catch (err) { console.error(chalk.red(`Error: ${(err as Error).message}`)); process.exit(1); }
    });

  // ── auth refresh ────────────────────────────────────────────────────────────
  cmd.command('refresh [alias]')
    .description('Refresh the session token for an account (token must not be expired)')
    .addHelpText('after', `
Examples:
  # Refresh the current account's token
  routerly auth refresh

  # Refresh a specific account by alias
  routerly auth refresh staging
`)
    .action(async (alias?: string) => {
      const account = alias ? await getAccount(alias) : await getCurrentAccount();
      if (!account) {
        await assertAccountFile();
        console.error(chalk.red(alias
          ? `Account "${alias}" not found. Run \`routerly auth ps\` to list accounts.`
          : 'Not logged in. Run: routerly auth login'));
        process.exit(1);
      }
      if (!account.refreshToken) {
        console.error(chalk.red(`No refresh token for "${account.alias}". Run: routerly auth login`));
        process.exit(1);
      }
      try {
        // A refresh token works once: not spent when the new session cannot be saved.
        await assertSavable();
        const url = `${account.serverUrl.replace(/\/$/, '')}/api/auth/refresh`;
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refreshToken: account.refreshToken }),
        });
        if (!res.ok) {
          const body = await res.json().catch(() => ({})) as { error?: string; message?: string };
          throw new ApiError(res.status, body.message ?? body.error ?? res.statusText, body.error);
        }
        const data = await res.json() as LoginResponse;
        let expiresAt = Date.now() + 3600_000;
        try {
          const p = JSON.parse(Buffer.from(data.token.split('.')[0]!, 'base64url').toString()) as { exp?: number };
          if (p.exp) expiresAt = p.exp;
        } catch { /* keep default */ }
        const saved = await applyRefresh(account.refreshToken, { token: data.token, expiresAt, ...(data.refreshToken ? { refreshToken: data.refreshToken } : {}) });
        if (!saved) {
          console.log(chalk.yellow(`"${account.alias}" was removed or signed in again meanwhile: nothing was saved.`));
          return;
        }
        printRefreshed(account.alias, expiresAt);
      } catch (err) {
        const other = err instanceof ApiError && err.status === 401 ? await newerSession(account) : null;
        if (other) {
          printRefreshed(other.alias, other.expiresAt);
          return;
        }
        if (err instanceof ApiError && err.status === 401) {
          console.error(chalk.red('Refresh token revoked. Run: routerly auth login'));
        } else {
          console.error(chalk.red(`Error: ${(err as Error).message}`));
        }
        process.exit(1);
      }
    });

  // ── auth logout ─────────────────────────────────────────────────────────────
  cmd.command('logout [alias]')
    .description('Remove a saved account (defaults to current)')
    .addHelpText('after', `
Examples:
  # Log out the currently active account
  routerly auth logout

  # Log out a specific account by alias
  routerly auth logout staging
`)
    .action(async (alias?: string) => {
      const target = alias ?? (await getCurrentAccount())?.alias;
      if (!target) {
        console.error(chalk.red('No account to log out from.'));
        process.exit(1);
      }
      const removed = await removeAccount(target);
      if (!removed) {
        console.error(chalk.red(`Account "${target}" not found.`));
        process.exit(1);
      }
      console.log(chalk.green(`✓ Logged out from "${target}".`));
    });

  // ── auth ps ─────────────────────────────────────────────────────────────────
  cmd.command('ps')
    .description('List all saved accounts')
    .addHelpText('after', `
Examples:
  # Show all saved accounts (* marks the active one)
  routerly auth ps
`)
    .action(async () => {
      const accounts = await listAccounts();
      const current = await getCurrentAccount();

      if (accounts.length === 0) {
        console.log(chalk.yellow('No accounts saved. Run: routerly auth login'));
        return;
      }

      const table = new Table({
        head: ['', 'Alias', 'Email', 'Role', 'Server', 'Expires'].map(h => chalk.cyan(h)),
      });

      for (const acc of accounts) {
        const isCurrent = acc.alias === current?.alias;
        const expired = acc.expiresAt < Date.now();
        const expStr = expired
          ? chalk.red('expired')
          : new Date(acc.expiresAt).toLocaleString();

        table.push([
          isCurrent ? chalk.green('*') : '',
          isCurrent ? chalk.bold(acc.alias) : acc.alias,
          acc.email,
          acc.role ?? chalk.gray('—'),
          acc.serverUrl,
          expStr,
        ]);
      }

      console.log(table.toString());
    });

  // ── auth switch ─────────────────────────────────────────────────────────────
  cmd.command('switch <alias>')
    .description('Switch to a different saved account')
    .addHelpText('after', `
Examples:
  # Switch to the "prod" account
  routerly auth switch prod

  # Switch back to the default account
  routerly auth switch default
`)
    .action(async (alias: string) => {
      const ok = await switchAccount(alias);
      if (!ok) {
        console.error(chalk.red(`Account "${alias}" not found. Run \`routerly auth ps\` to list accounts.`));
        process.exit(1);
      }
      const acc = await getAccount(alias);
      console.log(chalk.green(`✓ Switched to "${alias}" (${acc?.email} @ ${acc?.serverUrl})`));
    });

  // ── auth rename ─────────────────────────────────────────────────────────────
  cmd.command('rename <old-alias> <new-alias>')
    .description('Rename a saved account alias')
    .addHelpText('after', `
Examples:
  # Rename the default account to "work"
  routerly auth rename default work

  # Rename the staging account to "prod"
  routerly auth rename staging prod
`)
    .action(async (oldAlias: string, newAlias: string) => {
      const result = await renameAccount(oldAlias, newAlias);
      if (result === 'not_found') {
        console.error(chalk.red(`Account "${oldAlias}" not found. Run \`routerly auth ps\` to list accounts.`));
        process.exit(1);
      }
      if (result === 'conflict') {
        console.error(chalk.red(`Alias "${newAlias}" is already in use. Choose a different name.`));
        process.exit(1);
      }
      console.log(chalk.green(`✓ Account renamed: "${oldAlias}" → "${newAlias}"`))
    });

  // ── auth whoami ─────────────────────────────────────────────────────────────
  cmd.command('whoami')
    .description('Show the currently logged-in user from the server')
    .addHelpText('after', `
Examples:
  # Show the current user's email, role, and session info
  routerly auth whoami

  # Machine-readable output
  routerly auth whoami --json
`)
    .option('--json', 'Output as JSON')
    .action(async (opts: { json?: boolean }) => {
      const current = await getCurrentAccount();
      if (!current && opts.json) {
        console.error(chalk.red('Not logged in. Run: routerly auth login'));
        process.exit(1);
      }
      if (!current) {
        console.log(chalk.yellow('Not logged in. Run: routerly auth login'));
        if (getHomeInfo().overridden) console.log(chalk.gray(`  Home:    ${getHomeInfo().home} (ROUTERLY_HOME)`));
        return;
      }

      try {
        const me = await api<MeResponse>('GET', '/api/me');
        if (opts.json) {
          console.log(JSON.stringify({
            id: me.id,
            email: me.email,
            roleId: me.roleId,
            language: me.language ?? null,
            serverUrl: current.serverUrl,
            alias: current.alias,
            home: getHomeInfo().home,
            expiresAt: current.expiresAt,
          }, null, 2));
          return;
        }
        console.log(chalk.bold(`${me.email}`) + chalk.gray(` (role: ${me.roleId})`));
        console.log(chalk.gray(`  Server:  ${current.serverUrl}`));
        console.log(chalk.gray(`  Account: ${current.alias}`));
        if (getHomeInfo().overridden) console.log(chalk.gray(`  Home:    ${getHomeInfo().home} (ROUTERLY_HOME)`));
        console.log(chalk.gray(`  Expires: ${new Date(current.expiresAt).toLocaleString()}`));
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          console.error(chalk.red('Session expired. Run: routerly auth login'));
        } else {
          console.error(chalk.red(`Error: ${(err as Error).message}`));
        }
        process.exit(1);
      }
    });

  return cmd;
}
