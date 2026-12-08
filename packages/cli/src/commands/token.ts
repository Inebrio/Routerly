import { Command } from 'commander';
import chalk from 'chalk';
import Table from 'cli-table3';
import { api, ApiError } from '../api.js';
import {
  ACCESS_TOKEN_WARN_DAYS, API_TOKEN_MAX_DAYS, SCOPE_PRESETS, scopeFromPreset,
  type AccessToken, type ScopePreset, type TokenAudience,
} from '@routerly/shared';

/** A stored token as the API returns it: everything but the hash. */
type TokenRow = Omit<AccessToken, 'tokenHash'>;

const DAY_MS = 86_400_000;

function fail(err: unknown): never {
  console.error(chalk.red(err instanceof ApiError ? `Error: ${err.message}` : String(err)));
  process.exit(1);
}

/** An MCP token without a scope reads everything its owner can and changes nothing (ROUT-1093). */
function scopeCell(t: TokenRow): string {
  if (t.permissions) return t.permissions.join(', ');
  if (t.audience !== 'mcp') return 'all yours';
  return `all yours, read tools only${t.legacyWriteTools?.length ? ` (+ ${t.legacyWriteTools.join(', ')} kept)` : ''}`;
}

const fmt = (iso?: string) => (iso ? new Date(iso).toLocaleString() : chalk.gray('—'));

/** Expiry cell: the date, plus a text marker (not only color) when expired or close. */
function expiry(iso?: string): string {
  if (!iso) return chalk.gray('never');
  const left = new Date(iso).getTime() - Date.now();
  if (left <= 0) return `${fmt(iso)} ${chalk.red('(expired)')}`;
  if (left <= ACCESS_TOKEN_WARN_DAYS * DAY_MS) return `${fmt(iso)} ${chalk.yellow(`(expires in ${Math.ceil(left / DAY_MS)}d)`)}`;
  return fmt(iso);
}

/**
 * `routerly token list|create|revoke`: personal access tokens for the API and
 * MCP. With `legacyMcp` it is the deprecated `routerly mcp token` group, which
 * is the same command fixed to the MCP audience (removal tracked in QUALITY-DEBT.md).
 */
export function makeTokenCommand(legacyMcp = false): Command {
  const cmd = new Command('token').description(legacyMcp
    ? 'Deprecated: use "routerly token --for mcp". Manage your personal MCP tokens'
    : 'Manage your personal access tokens (management API and MCP)');
  const deprecated = () => { if (legacyMcp) console.error(chalk.yellow('Deprecated: use "routerly token" (add --for mcp).')); };
  const forOption = (c: Command) => (legacyMcp ? c : c.option('--for <audience>', 'api (management API and CLI) or mcp', 'api'));
  const audienceOf = (opts: { for?: string }): TokenAudience => {
    const a = legacyMcp ? 'mcp' : opts.for;
    if (a !== 'api' && a !== 'mcp') fail(new Error('--for must be "api" or "mcp".'));
    return a;
  };
  const base = legacyMcp ? 'routerly mcp token' : 'routerly token';

  forOption(cmd.command('list'))
    .description('List your tokens')
    .option('--all', 'Show tokens of every use, not only --for')
    .option('--json', 'Output raw JSON')
    .addHelpText('after', `
Examples:
  ${base} list
  ${base} list --json
`)
    .action(async (opts: { for?: string; all?: boolean; json?: boolean }) => {
      deprecated();
      try {
        const audience = opts.all ? undefined : audienceOf(opts);
        const tokens = (await api<TokenRow[]>('GET', '/api/me/access-tokens')).filter(t => !audience || t.audience === audience);
        if (opts.json) {
          console.log(JSON.stringify(tokens, null, 2));
          return;
        }
        if (tokens.length === 0) {
          console.log(chalk.yellow(`No tokens yet. Create one: ${base} create <name>${legacyMcp ? '' : ' --scope read-only'}`));
          return;
        }
        const table = new Table({
          head: ['ID', 'Name', 'Use', 'Scope', 'Created', 'Last used', 'Expires'].map(h => chalk.cyan(h)),
        });
        for (const t of tokens) {
          table.push([t.id, t.name, t.audience, scopeCell(t), fmt(t.createdAt), fmt(t.lastUsedAt), expiry(t.expiresAt)]);
        }
        console.log(table.toString());
      } catch (err) {
        fail(err);
      }
    });

  forOption(cmd.command('create <name>'))
    .description('Create a token (shown only once)')
    .option('--scope <list>', `Comma-separated permissions (subset of yours), or ${SCOPE_PRESETS.join(' | ')}. Required for api`)
    .option('--days <n>', `Validity in days (api: 1-${API_TOKEN_MAX_DAYS}, default 90; mcp: optional)`)
    .option('--expires <date>', 'Expiry date instead of --days, e.g. 2027-01-01')
    .option('--json', 'Output raw JSON')
    .addHelpText('after', `
The token acts as you, limited to --scope. An api token cannot create tokens or change credentials.
An mcp token without --scope only reads: MCP tools that change configuration need a --scope that
names their permission (e.g. token:write, router:write).
Use it with: routerly auth login --url <url> --token <token>

Examples:
  ${base} create ci --scope read-only --days 30
  ${base} create nightly --scope model:read,model:write --expires 2027-01-01 --json
${legacyMcp ? `  ${base} create agent --scope router:read,token:write\n` : '  routerly token create laptop --for mcp\n  routerly token create agent --for mcp --scope router:read,token:write\n'}`)
    .action(async (name: string, opts: { for?: string; scope?: string; days?: string; expires?: string; json?: boolean }) => {
      deprecated();
      try {
        const audience = audienceOf(opts);
        if (opts.days && opts.expires) fail(new Error('Use either --days or --expires, not both.'));
        let expiresAt: string | undefined;
        if (opts.expires) {
          const parsed = new Date(opts.expires);
          if (Number.isNaN(parsed.getTime())) fail(new Error('--expires must be a valid date, e.g. 2027-01-01.'));
          if (parsed.getTime() <= Date.now()) fail(new Error('--expires must be in the future.'));
          expiresAt = parsed.toISOString();
        } else if (opts.days !== undefined || audience === 'api') {
          const days = Number(opts.days ?? 90);
          if (!Number.isInteger(days) || days < 1 || (audience === 'api' && days > API_TOKEN_MAX_DAYS)) {
            fail(new Error(`--days must be an integer between 1 and ${API_TOKEN_MAX_DAYS}.`));
          }
          expiresAt = new Date(Date.now() + days * DAY_MS).toISOString();
        }

        let permissions: string[] | undefined;
        if (opts.scope) {
          if ((SCOPE_PRESETS as readonly string[]).includes(opts.scope)) {
            const me = await api<{ permissions: string[] }>('GET', '/api/me');
            permissions = scopeFromPreset(opts.scope as ScopePreset, me.permissions);
          } else {
            permissions = opts.scope.split(',').map(p => p.trim()).filter(Boolean);
          }
        } else if (audience === 'api') {
          fail(new Error(`--scope is required for an api token: a permission list, or ${SCOPE_PRESETS.join(' | ')}.`));
        }

        const created = await api<TokenRow & { token: string }>('POST', '/api/me/access-tokens', {
          name, audience,
          ...(expiresAt ? { expiresAt } : {}),
          ...(permissions ? { permissions } : {}),
        });
        if (opts.json) {
          console.log(JSON.stringify(created, null, 2));
          return;
        }
        console.log(chalk.green(`✓ ${audience.toUpperCase()} token "${created.name}" created.`));
        console.log(chalk.bold('\nToken (save it now, it is shown only once):'));
        console.log(chalk.yellow(created.token));
        console.log(chalk.gray(`  ID:      ${created.id}`));
        if (created.expiresAt) console.log(chalk.gray(`  Expires: ${fmt(created.expiresAt)}`));
        if (audience === 'mcp') console.log(chalk.gray(`\nNext: configure your MCP clients with: routerly mcp connect`));
      } catch (err) {
        fail(err);
      }
    });

  cmd.command('revoke <token-id>')
    .alias('remove')
    .description('Revoke one of your tokens')
    .addHelpText('after', `
Examples:
  ${base} revoke <token-id>
`)
    .action(async (tokenId: string) => {
      deprecated();
      try {
        await api<void>('DELETE', `/api/me/access-tokens/${encodeURIComponent(tokenId)}`);
        console.log(chalk.green('✓ Token revoked. Anything using it stops working immediately.'));
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          console.error(chalk.red(`Token "${tokenId}" not found.`));
          process.exit(1);
        }
        fail(err);
      }
    });

  return cmd;
}
