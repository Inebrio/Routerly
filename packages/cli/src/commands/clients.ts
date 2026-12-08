import { Command } from 'commander';
import chalk from 'chalk';
import Table from 'cli-table3';
import { api, ApiError } from '../api.js';
import { requireAccount } from '../store.js';
import { INTEGRATIONS, acquireToken } from '../clients/index.js';
import type { ClientIntegration } from '../clients/index.js';
import { redactSecrets } from '../lib/redact.js';
import { restoreBackup, listBackups } from '../lib/safe-file.js';
import { AUTO_MODEL, CLIENT_REGISTRY, EXAMPLE_LANGUAGES, EXAMPLE_VARIANTS, buildExample, buildSnippet } from '@routerly/shared';
import type { ClientMeta, ExampleLanguage, ExampleVariant, RouterConfig, SupportState } from '@routerly/shared';
import { ask } from '../prompt.js';


function colorSupportState(state: SupportState): string {
  switch (state) {
    case 'auto-configurable':
    case 'launchable':
      return chalk.green(state);
    case 'documented':
      return chalk.gray(state);
    case 'partial':
    case 'stale':
      return chalk.yellow(state);
    default:
      return state;
  }
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function resolveIntegration(id: string): ClientIntegration {
  const integration = INTEGRATIONS[id];
  if (!integration) {
    console.error(chalk.red(`Unknown client "${id}". Run \`routerly clients list\` to see supported clients.`));
    process.exit(1);
  }
  return integration;
}

async function resolveRouterForConfigure(explicit: string | undefined): Promise<RouterConfig> {
  const routers = await api<RouterConfig[]>('GET', '/api/routers');
  if (explicit) {
    const router = routers.find(p => p.id === explicit || p.name === explicit);
    if (!router) {
      console.error(chalk.red(`Router "${explicit}" not found. Run \`routerly router list\` to see available routers.`));
      process.exit(1);
    }
    return router;
  }
  if (routers.length === 0) {
    console.error(chalk.red('No routers found. Create one first: routerly router create --name <name>'));
    process.exit(1);
  }
  const { routerId } = await ask([{
    type: 'select',
    name: 'routerId',
    message: 'Select a router to configure:',
    choices: routers.map(p => ({ name: p.name, value: p.id })),
  }]) as { routerId: string };
  return routers.find(p => p.id === routerId)!;
}

/** Registry order, so every surface lists the clients the same way. */
function listIntegrations(): ClientIntegration[] {
  return CLIENT_REGISTRY.map(meta => INTEGRATIONS[meta.id]).filter((i): i is ClientIntegration => i !== undefined);
}

function isAutoConfigurable(integration: ClientIntegration): boolean {
  return integration.supportState === 'auto-configurable' || integration.supportState === 'launchable';
}

/** Prints the manual steps for a client this CLI cannot write a config for. */
function printManualSteps(meta: ClientMeta, steps: string, header: string): void {
  console.log(chalk.bold(`\n${meta.label}: ${header}`));
  // Claude Desktop's config file is its MCP side; the gateway setup is in-app.
  if (meta.configKind !== 'ui' && meta.configKind !== 'env' && meta.id !== 'claude-desktop') {
    console.log(chalk.gray(`  Config file: ${meta.configPathHint}`));
  }
  console.log('');
  console.log(steps);
  console.log('');
  console.log(chalk.gray(`Docs: https://doc.routerly.ai/next/${meta.docSlug}`));
}

type GatewayBase = { url: string; source: 'publicUrl' | 'request' | 'account'; loopback: boolean };

const isLoopbackUrl = (u: string): boolean => {
  try {
    const h = new URL(u).hostname;
    return h === 'localhost' || h.startsWith('127.') || h === '[::1]';
  } catch { return false; }
};

/** Gateway root as the service resolves it (publicUrl, else request origin); falls back to the login URL when the route is unavailable. */
export async function gatewayBase(fallback: string): Promise<GatewayBase> {
  try {
    const res = await api<{ clients: { baseUrl: string }[]; baseUrlSource?: 'publicUrl' | 'request'; baseUrlLoopback?: boolean }>('GET', '/api/clients');
    const url = res.clients[0]?.baseUrl;
    if (url) {
      const clean = url.replace(/\/$/, '');
      return { url: clean, source: res.baseUrlSource ?? 'request', loopback: res.baseUrlLoopback ?? isLoopbackUrl(clean) };
    }
  } catch (err) {
    // 401/403 are real session errors; 404, 5xx and network errors fall back.
    if (err instanceof ApiError && (err.status === 401 || err.status === 403)) throw err;
  }
  const clean = fallback.replace(/\/$/, '');
  return { url: clean, source: 'account', loopback: isLoopbackUrl(clean) };
}

export const LOOPBACK_HINT = 'is a loopback address: clients on other machines cannot reach it. Set a public address with `routerly service configure --public-url <url>`.';

function warnGateway(base: GatewayBase): void {
  if (base.source === 'account') console.error(chalk.yellow(`⚠ Could not read the gateway address from the service; using the login URL ${base.url}.`));
  if (base.loopback) console.error(chalk.yellow(`⚠ ${base.url} ${LOOPBACK_HINT}`));
}

export function makeClientsCommand(): Command {
  const cmd = new Command('clients').description('Configure local AI coding clients (Claude Code, Claude Desktop, Codex, ChatGPT Desktop, OpenCode, OpenClaw, Continue, Cursor, Cline, Zed) to use Routerly');

  // ── clients list ─────────────────────────────────────────────────────────────
  cmd.command('list')
    .description('List supported clients and their support level')
    .option('--json', 'Output as JSON')
    .addHelpText('after', `
Examples:
  routerly clients list
  routerly clients list --json
`)
    .action(async (opts: { json?: boolean }) => {
      const integrations = listIntegrations();
      const modesOf = (id: string) => CLIENT_REGISTRY.find(c => c.id === id)?.modes ?? [];
      if (opts.json) {
        console.log(JSON.stringify(
          integrations.map(i => ({ id: i.id, label: i.label, supportState: i.supportState, modes: modesOf(i.id) })),
          null,
          2
        ));
        return;
      }
      const table = new Table({ head: ['ID', 'Label', 'Support', 'Modes'].map(h => chalk.cyan(h)) });
      for (const i of integrations) {
        table.push([i.id, i.label, colorSupportState(i.supportState), modesOf(i.id).join(', ')]);
      }
      console.log(table.toString());
    });

  // ── clients endpoints ────────────────────────────────────────────────────────
  cmd.command('endpoints')
    .description('Show the base URL, key and model any OpenAI or Anthropic client needs')
    .option('--json', 'Output as JSON')
    .addHelpText('after', `
Examples:
  routerly clients endpoints
  routerly clients endpoints --json
`)
    .action(async (opts: { json?: boolean }) => {
      try {
        // The service reports the root as the request reached it, so the URL
        // printed here is one the caller can actually use.
        const res = await api<{ clients: { baseUrl: string }[]; advertisedAddresses: string[] }>('GET', '/api/clients');
        const root = (res.clients[0]?.baseUrl ?? '').replace(/\/$/, '');
        const endpoints = {
          openaiBaseUrl: `${root}/v1`,
          anthropicBaseUrl: root,
          model: AUTO_MODEL,
          advertisedAddresses: res.advertisedAddresses,
        };
        if (opts.json) {
          console.log(JSON.stringify(endpoints, null, 2));
          return;
        }
        console.log(chalk.bold('\nPoint any client here'));
        console.log(chalk.gray('  OpenAI base URL:     ') + endpoints.openaiBaseUrl);
        console.log(chalk.gray('  Anthropic base URL:  ') + endpoints.anthropicBaseUrl);
        console.log(chalk.gray('  API key:             ') + 'a router token, as Authorization: Bearer or x-api-key');
        console.log(chalk.gray('  Model:               ') + `${AUTO_MODEL} (Routerly picks), or any model id`);
        if (endpoints.advertisedAddresses.length > 0) {
          console.log(chalk.gray('  From other machines: ') + endpoints.advertisedAddresses.join(', '));
        }
        console.log('');
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          console.error(chalk.red('Client configurator is not available on this service.'));
        } else {
          console.error(chalk.red(`Error: ${errMsg(err)}`));
        }
        process.exit(1);
      }
    });

  // ── clients examples ─────────────────────────────────────────────────────────
  cmd.command('examples [language]')
    .description('Print ready-to-paste code that calls the gateway (curl, python, node, browser, java, go, csharp, php, ruby)')
    .option('--variant <variant>', 'simple, streaming or tools', 'simple')
    .option('--router <name>', 'Router name, written in the header comment')
    .option('--json', 'Output as JSON')
    .addHelpText('after', `
Examples:
  routerly clients examples
  routerly clients examples curl
  routerly clients examples python --variant streaming
  routerly clients examples go --variant tools --router "My router"
`)
    .action(async (language: string | undefined, opts: { variant: string; router?: string; json?: boolean }) => {
      const ids = EXAMPLE_LANGUAGES.map(l => l.id);
      if (!language) {
        if (opts.json) console.log(JSON.stringify(EXAMPLE_LANGUAGES, null, 2));
        else console.log(`Languages: ${ids.join(', ')}\nVariants: ${EXAMPLE_VARIANTS.join(', ')}`);
        return;
      }
      if (!ids.includes(language as ExampleLanguage) || !EXAMPLE_VARIANTS.includes(opts.variant as ExampleVariant)) {
        console.error(chalk.red(`Unknown language or variant. Languages: ${ids.join(', ')}. Variants: ${EXAMPLE_VARIANTS.join(', ')}.`));
        process.exit(1);
      }
      try {
        const res = await api<{ clients: { baseUrl: string }[] }>('GET', '/api/clients');
        const code = buildExample(language as ExampleLanguage, opts.variant as ExampleVariant, {
          baseUrl: res.clients[0]?.baseUrl ?? '',
          routerName: opts.router,
        });
        if (opts.json) console.log(JSON.stringify({ language, variant: opts.variant, code }, null, 2));
        else console.log(code);
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          console.error(chalk.red('Client configurator is not available on this service.'));
        } else {
          console.error(chalk.red(`Error: ${errMsg(err)}`));
        }
        process.exit(1);
      }
    });

  // ── clients inspect ──────────────────────────────────────────────────────────
  cmd.command('inspect <id>')
    .description('Show detection and current configuration status for a client')
    .option('--json', 'Output as JSON')
    .addHelpText('after', `
Examples:
  routerly clients inspect claude-code
  routerly clients inspect codex --json
`)
    .action(async (id: string, opts: { json?: boolean }) => {
      const integration = resolveIntegration(id);
      try {
        const [detected, inspected] = await Promise.all([integration.detect(), integration.inspect()]);
        if (opts.json) {
          console.log(JSON.stringify({
            id: integration.id,
            label: integration.label,
            supportState: integration.supportState,
            detect: detected,
            inspect: inspected,
          }, null, 2));
          return;
        }
        console.log(chalk.bold(`\n${integration.label}`));
        console.log(chalk.gray('  Support:    ') + colorSupportState(integration.supportState));
        console.log(chalk.gray('  Installed:  ') + (detected.installed ? chalk.green('yes') : chalk.gray('no'))
          + (detected.version ? chalk.gray(` (${detected.version})`) : ''));
        console.log(chalk.gray('  Config:     ') + inspected.configPath + (inspected.exists ? '' : chalk.gray(' (not found)')));
        console.log(chalk.gray('  Configured: ') + (inspected.routerlyConfigured ? chalk.green('yes') : chalk.gray('no')));
        if (inspected.currentBaseUrl) {
          console.log(chalk.gray('  Base URL:   ') + inspected.currentBaseUrl + (inspected.stale ? chalk.yellow(' (stale)') : ''));
        }
        console.log('');
      } catch (err) {
        console.error(chalk.red(`Error: ${errMsg(err)}`));
        process.exit(1);
      }
    });

  // ── clients configure ────────────────────────────────────────────────────────
  cmd.command('configure <id>')
    .description('Write Routerly connection settings into a client config file')
    .option('--router <id>', 'Router name or ID to use for the token (prompts if omitted)')
    .option('--token <token>', 'Use this token instead of minting a new one')
    .option('--yes', 'Skip the token-mint consent prompt')
    .option('--json', 'Output the plan/apply/validate result as JSON')
    .addHelpText('after', `
Examples:
  routerly clients configure claude-code --router my-api
  routerly clients configure codex --router my-api --token sk-rt-...
  routerly clients configure opencode --router my-api --yes
  routerly clients configure zed --router my-api --yes      # prints manual steps
  routerly clients configure claude-desktop --router my-api  # prints the Cowork 3P steps
`)
    .action(async (id: string, opts: { router?: string; token?: string; yes?: boolean; json?: boolean }) => {
      const integration = resolveIntegration(id);
      const meta = CLIENT_REGISTRY.find(c => c.id === id)!;
      try {
        const router = await resolveRouterForConfigure(opts.router);
        const account = await requireAccount();

        if (!opts.token && !opts.yes) {
          const { proceed } = await ask([{
            type: 'confirm',
            name: 'proceed',
            message: `Mint a new Routerly token for router "${router.name}" to configure ${integration.label}?`,
            default: true,
          }]) as { proceed: boolean };
          if (!proceed) {
            if (opts.json) console.log(JSON.stringify({ aborted: true }));
            else console.log(chalk.yellow('Aborted.'));
            return;
          }
        }

        const token = await acquireToken({ routerId: router.id, ...(opts.token ? { explicitToken: opts.token } : {}) });
        const base = await gatewayBase(account.serverUrl);
        warnGateway(base);

        // Documented client: no file this CLI can back up, write and roll
        // back. The token is still minted, the user needs it for the steps.
        if (!isAutoConfigurable(integration)) {
          const steps = buildSnippet(meta, base.url, token);
          if (opts.json) {
            console.log(JSON.stringify({ id: meta.id, label: meta.label, manual: true, mode: 'llm', steps }, null, 2));
            return;
          }
          printManualSteps(meta, steps, 'is configured by hand');
          return;
        }

        const target = { baseUrl: base.url, token, wireFormat: meta.wireFormat };
        const plan = await integration.plan(target);
        // Display-only copy: the real token is written to the file, never printed.
        const hide = (text: string): string => redactSecrets(text, [token]);
        const shown = { ...plan, before: hide(plan.before), after: hide(plan.after) };

        if (!opts.json) {
          console.log(chalk.bold(`\nPlan for ${integration.label} (${plan.filePath}):`));
          console.log(chalk.gray('--- before ---'));
          console.log(shown.before || chalk.gray('(file does not exist)'));
          console.log(chalk.gray('--- after ----'));
          console.log(shown.after);
        }

        const applied = await integration.apply(plan);
        const validated = await integration.validate();

        if (opts.json) {
          console.log(JSON.stringify({ plan: shown, applied, validated }, null, 2));
          return;
        }

        console.log(chalk.green(`✓ ${integration.label} configured (${applied.filePath}).`));
        console.log(chalk.gray(`  Backup ID: ${applied.backupId} (undo with \`routerly clients undo ${applied.backupId}\`)`));
        if (validated.ok) {
          console.log(chalk.green(`✓ ${validated.message}`));
        } else {
          console.log(chalk.yellow(`⚠ ${validated.message}`));
        }
      } catch (err) {
        if (err instanceof ApiError) console.error(chalk.red(`Error: ${err.message}`));
        else console.error(chalk.red(`Error: ${errMsg(err)}`));
        process.exit(1);
      }
    });

  // ── clients doctor ───────────────────────────────────────────────────────────
  cmd.command('doctor')
    .description('Check Routerly service reachability and client configurator module status')
    .addHelpText('after', `
Examples:
  routerly clients doctor
`)
    .action(async () => {
      let hadError = false;
      try {
        const info = await api<{ version: string }>('GET', '/api/system/info');
        console.log(chalk.green(`✓ Routerly service reachable (version ${info.version}).`));
      } catch (err) {
        console.error(chalk.red(`✗ Routerly service unreachable: ${errMsg(err)}`));
        hadError = true;
      }
      try {
        const res = await api<{ enabled: boolean; clients: unknown[] }>('GET', '/api/clients');
        console.log(chalk.green(`✓ Client configurator available (${res.clients.length} client(s) registered).`));
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          console.log(chalk.yellow('  Client configurator is not available on this service.'));
        } else {
          console.error(chalk.red(`✗ Could not check client configurator module: ${errMsg(err)}`));
          hadError = true;
        }
      }
      if (hadError) process.exit(1);
    });

  // ── clients undo ─────────────────────────────────────────────────────────────
  cmd.command('undo <backupId>')
    .description('Restore a client config file from a backup created by `clients configure`')
    .addHelpText('after', `
Examples:
  routerly clients undo a1b2c3d4-e5f6-7890-abcd-ef1234567890
`)
    .action(async (backupId: string) => {
      try {
        const backups = await listBackups();
        const manifest = backups.find(b => b.backupId === backupId);
        if (!manifest) {
          console.error(chalk.red(`Backup "${backupId}" not found. Backup IDs are printed by \`routerly clients configure\`.`));
          process.exit(1);
        }
        await restoreBackup(backupId);
        console.log(chalk.green(`✓ Restored ${manifest.originalPath} (client: ${manifest.clientId}).`));
      } catch (err) {
        console.error(chalk.red(`Error: ${errMsg(err)}`));
        process.exit(1);
      }
    });

  // ── clients launch ───────────────────────────────────────────────────────────
  cmd.command('launch <id>')
    .description('Launch an installed client (only for clients that support it)')
    .addHelpText('after', `
Examples:
  routerly clients launch claude-code
`)
    .action(async (id: string) => {
      const integration = resolveIntegration(id);
      if (!integration.launch) {
        console.error(chalk.red(`${integration.label} does not support launching from Routerly.`));
        process.exit(1);
      }
      try {
        await integration.launch();
        console.log(chalk.green(`✓ ${integration.label} exited.`));
      } catch (err) {
        console.error(chalk.red(`Error: ${errMsg(err)}`));
        process.exit(1);
      }
    });

  return cmd;
}
