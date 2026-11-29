import { Command } from 'commander';
import chalk from 'chalk';
import Table from 'cli-table3';
import { api, ApiError } from '../api.js';
import { isSsoAccount, ssoProviderIdOf, type UserConfig } from '@routerly/shared';

export function makeUserCommand(): Command {
  const cmd = new Command('user').description('Manage dashboard users');

  // ── user list ──
  cmd.command('list')
    .description('List all users')
    .option('--json', 'Output as JSON')
    .addHelpText('after', `
Examples:
  # Show all dashboard users with their roles and router access
  routerly user list

  # Machine-readable output (id, email, roleId, routerIds, language, source, ssoProviderId, suspendedAt)
  routerly user list --json
`)
    .action(async (opts: { json?: boolean }) => {
      try {
        const users = await api<UserConfig[]>('GET', '/api/users');
        if (opts.json) {
          // Whitelist: the raw record carries secret-bearing fields that must not reach stdout.
          console.log(JSON.stringify(users.map(u => ({
            id: u.id,
            email: u.email,
            roleId: u.roleId,
            routerIds: u.routerIds,
            language: u.language ?? null,
            source: isSsoAccount(u) ? 'sso' : 'local',
            ssoProviderId: ssoProviderIdOf(u) ?? null,
            suspendedAt: u.suspendedAt ?? null,
          })), null, 2));
          return;
        }
        if (users.length === 0) {
          console.log(chalk.yellow('No users yet. Use `routerly user add` to create one.'));
          return;
        }
        const table = new Table({
          head: ['ID', 'Email', 'Role', 'Routers', 'Access'].map(h => chalk.cyan(h)),
        });
        for (const u of users) {
          table.push([u.id, u.email, u.roleId, u.routerIds.join(', ') || 'all', (isSsoAccount(u) ? `SSO: ${ssoProviderIdOf(u) ?? '?'}` : 'local') + (u.suspendedAt ? chalk.red(' (suspended)') : '')]);
        }
        console.log(table.toString());
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  // ── user add ──
  cmd.command('add')
    .description('Create a new dashboard user')
    .addHelpText('after', `
Examples:
  # Create a viewer (default role)
  routerly user add --email alice@example.com --password secret

  # Create an admin user
  routerly user add --email admin@example.com --password secret --role admin

  # Create a user restricted to specific routers
  routerly user add \\
    --email dev@example.com --password secret \\
    --role developer --routers proj-1,proj-2
`)
    .requiredOption('--email <email>', 'User email')
    .option('--password <password>', 'Initial password')
    .option('--password-stdin', 'Read password from ROUTERLY_USER_PASSWORD env var')
    .option('--role <roleId>', 'Role ID to assign', 'viewer')
    .option('--routers <ids>', 'Comma-separated router IDs this user can access (empty = all)')
    .action(async (opts: { email: string; password?: string; passwordStdin?: boolean; role: string; routers?: string }) => {
      let password = opts.password;
      if (opts.passwordStdin) {
        password = process.env.ROUTERLY_USER_PASSWORD;
      }
      if (!password) {
        console.error(chalk.red('Error: --password or --password-stdin is required.'));
        process.exit(1);
      }
      const body = {
        email: opts.email,
        password,
        roleId: opts.role,
        routerIds: (opts.routers ?? '').split(',').map((s: string) => s.trim()).filter(Boolean),
      };

      try {
        await api<UserConfig>('POST', '/api/users', body);
        console.log(chalk.green(`✓ User "${opts.email}" created with role "${opts.role}".`));
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          console.error(chalk.red(`User "${opts.email}" already exists.`));
        } else {
          console.error(chalk.red(`Error: ${(err as Error).message}`));
        }
        process.exit(1);
      }
    });

  // ── user 2fa ──
  const tfaCmd = cmd.command('2fa').description('Manage user two-factor authentication (admin only)');

  tfaCmd.command('status <email>')
    .description('Show 2FA status for a user')
    .addHelpText('after', `
Examples:
  routerly user 2fa status alice@example.com
`)
    .action(async (email: string) => {
      try {
        const users = await api<UserConfig[]>('GET', '/api/users');
        const user = users.find(u => u.email === email);
        if (!user) {
          console.error(chalk.red(`User "${email}" not found.`));
          process.exit(1);
          return;
        }
        const enabled = (user as UserConfig & { totpEnabled?: boolean }).totpEnabled === true;
        console.log(`2FA for ${chalk.cyan(email)}: ${enabled ? chalk.green('enabled') : chalk.yellow('disabled')}`);
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  tfaCmd.command('reset <email>')
    .description('Reset (disable) 2FA for a user — admin action')
    .addHelpText('after', `
Examples:
  routerly user 2fa reset alice@example.com
`)
    .action(async (email: string) => {
      try {
        const users = await api<UserConfig[]>('GET', '/api/users');
        const user = users.find(u => u.email === email);
        if (!user) {
          console.error(chalk.red(`User "${email}" not found.`));
          process.exit(1);
          return;
        }
        await api<{ ok: boolean }>('POST', `/api/users/${encodeURIComponent(user.id)}/2fa/reset`);
        console.log(chalk.green(`✓ 2FA reset for "${email}".`));
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  // ── user remove ──
  cmd.command('remove <email>')
    .description('Remove a user by email')
    .addHelpText('after', `
Examples:
  # Remove a user by their email address
  routerly user remove alice@example.com
`)
    .action(async (email: string) => {
      try {
        // Resolve email → id first
        const users = await api<UserConfig[]>('GET', '/api/users');
        const user = users.find(u => u.email === email);
        if (!user) {
          console.error(chalk.red(`User "${email}" not found.`));
          process.exit(1);
          return;
        }
        await api<void>('DELETE', `/api/users/${encodeURIComponent(user.id)}`);
        console.log(chalk.green(`✓ User "${email}" removed.`));
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  return cmd;
}
