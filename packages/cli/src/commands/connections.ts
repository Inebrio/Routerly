import { Command } from 'commander';
import chalk from 'chalk';
import Table from 'cli-table3';
import { api, ApiError } from '../api.js';
import type { ProviderConnection } from '@routerly/shared';

// Canonical flat credential field set the server understands (all optional strings).
// Keys are the camelCase Commander produces from the corresponding `--kebab` flags,
// so building the credentials object is a straight copy of whichever flags were set.
const CREDENTIAL_KEYS = [
  'apiKey', 'cfClearance',
  'azureResourceName', 'azureDeploymentId', 'azureApiVersion',
  'awsRegion', 'awsAccessKeyId', 'awsSecretAccessKey', 'awsSessionToken',
  'vertexProjectId', 'vertexLocation', 'vertexServiceAccountKey',
] as const;

type CredentialOpts = Partial<Record<(typeof CREDENTIAL_KEYS)[number], string>> & { credentialsJson?: string };

/** True if the user passed at least one credential flag (including --credentials-json). */
export function hasAnyCredentialFlag(opts: CredentialOpts): boolean {
  return CREDENTIAL_KEYS.some(k => opts[k] !== undefined) || opts.credentialsJson !== undefined;
}

/**
 * Build the flat credentials object from the flags the user actually passed.
 * `--credentials-json` merges last (advanced escape hatch). Throws on invalid JSON.
 */
export function buildCredentialsFromOpts(opts: CredentialOpts): Record<string, unknown> {
  const credentials: Record<string, unknown> = {};
  for (const key of CREDENTIAL_KEYS) {
    const v = opts[key];
    if (v !== undefined) credentials[key] = v;
  }
  if (opts.credentialsJson) {
    Object.assign(credentials, JSON.parse(opts.credentialsJson) as Record<string, unknown>);
  }
  return credentials;
}

/** Attach the provider-aware credential flags shared by `add` and `edit`. */
function addCredentialOptions(c: Command): Command {
  return c
    .option('--api-key <key>', 'API key credential (stored plaintext; file permissions protect it)')
    .option('--cf-clearance <value>', 'Cloudflare clearance token (web providers)')
    .option('--aws-region <region>', 'AWS region (Bedrock)')
    .option('--aws-access-key-id <id>', 'AWS access key ID (Bedrock)')
    .option('--aws-secret-access-key <key>', 'AWS secret access key (Bedrock)')
    .option('--aws-session-token <token>', 'AWS session token (Bedrock)')
    .option('--azure-resource-name <name>', 'Azure resource name')
    .option('--azure-deployment-id <id>', 'Azure deployment ID')
    .option('--azure-api-version <version>', 'Azure API version')
    .option('--vertex-project-id <id>', 'Vertex project ID')
    .option('--vertex-location <location>', 'Vertex location')
    .option('--vertex-service-account-key <json>', 'Vertex service account key (JSON)')
    .option('--credentials-json <json>', 'Full credentials object as JSON (advanced; merged last)');
}

export function makeConnectionsCommand(): Command {
  const cmd = new Command('connections').description('Manage provider connections (credentials shared by one or more model instances)');

  // ── connections list ──
  cmd.command('list')
    .description('List configured provider connections')
    .option('--json', 'Output as JSON')
    .addHelpText('after', `
Examples:
  routerly connections list
  routerly connections list --json
`)
    .action(async (opts: { json?: boolean }) => {
      try {
        const connections = await api<ProviderConnection[]>('GET', '/api/connections');
        if (opts.json) {
          // ponytail: server already redacts credentials, but strip client-side too so
          // "credentials never printed" is a CLI-level guarantee, not just server trust.
          const safe = connections.map(({ credentials: _credentials, ...rest }) => rest);
          console.log(JSON.stringify(safe, null, 2));
          return;
        }
        if (connections.length === 0) {
          console.log(chalk.yellow('No connections configured yet. Use `routerly connections add` to add one.'));
          return;
        }
        const table = new Table({
          head: ['ID', 'Provider', 'Label', 'Endpoint', 'Enabled'].map(h => chalk.cyan(h)),
        });
        for (const c of connections) {
          table.push([
            c.id,
            c.providerName ? `${c.providerId} (${c.providerName})` : c.providerId,
            c.label,
            c.endpoint ?? chalk.gray('-'),
            c.enabled ? chalk.green('yes') : chalk.gray('no'),
          ]);
        }
        console.log(table.toString());
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  // ── connections add ──
  addCredentialOptions(
    cmd.command('add')
      .description('Add a provider connection')
      .requiredOption('--provider-id <id>', 'Provider ID (e.g. openai, anthropic, ollama, bedrock, typesafe)')
      .option('--label <label>', 'Unique name for this connection (default: generated from the provider, e.g. openai-2)')
      .option('--provider-name <name>', 'Upstream provider behind a custom connection (e.g. deepseek); used as the model ID prefix')
      .option('--endpoint <url>', 'Custom API endpoint (uses provider default if omitted)'),
  )
    .option('--enabled', 'Enable immediately (default: true)')
    .option('--no-enabled', 'Add disabled')
    .addHelpText('after', `
Examples:
  routerly connections add --provider-id openai --api-key sk-...
  routerly connections add --provider-id openai --label "Main OpenAI" --api-key sk-...
  routerly connections add --provider-id ollama --label "Local Ollama" --endpoint http://localhost:11434/v1
  routerly connections add --provider-id bedrock --label "AWS Bedrock" \\
    --aws-region us-east-1 --aws-access-key-id AKIA... --aws-secret-access-key ...
  routerly connections add --provider-id anthropic --label "Anthropic" \\
    --credentials-json '{"apiKey":"sk-ant-..."}'
  routerly connections add --provider-id custom --provider-name deepseek --label "DeepSeek" \\
    --endpoint https://api.deepseek.com/v1 --api-key sk-...
`)
    .action(async (opts: CredentialOpts & {
      providerId: string; label?: string; providerName?: string; endpoint?: string; enabled?: boolean;
    }) => {
      // ponytail: `--enabled`/`--no-enabled` both declared without a shared default leaves
      // opts.enabled undefined when neither flag is passed; the POST schema requires a boolean.
      const enabled = opts.enabled ?? true;
      let credentials: Record<string, unknown>;
      try {
        credentials = buildCredentialsFromOpts(opts);
      } catch {
        console.error(chalk.red('--credentials-json: invalid JSON'));
        process.exit(1);
        return;
      }

      const body = {
        providerId: opts.providerId,
        ...(opts.providerName ? { providerName: opts.providerName } : {}),
        // Omitted entirely when not given: the server names the connection after its provider.
        ...(opts.label ? { label: opts.label } : {}),
        credentials,
        ...(opts.endpoint ? { endpoint: opts.endpoint } : {}),
        enabled,
      };

      try {
        const created = await api<ProviderConnection>('POST', '/api/connections', body);
        console.log(chalk.green(`✓ Connection "${created.label}" added (id: ${created.id}).`));
      } catch (err) {
        if (err instanceof ApiError) console.error(chalk.red(`API error ${err.status}: ${err.message}`));
        else console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  // ── connections edit ──
  addCredentialOptions(
    cmd.command('edit <id>')
      .description('Edit a provider connection (only the fields you pass are changed)')
      .option('--label <label>', 'Display label for this connection')
      .option('--provider-name <name>', 'Upstream provider behind a custom connection (e.g. deepseek)')
      .option('--endpoint <url>', 'Custom API endpoint'),
  )
    .option('--enabled', 'Enable the connection')
    .option('--no-enabled', 'Disable the connection')
    .addHelpText('after', `
Examples:
  routerly connections edit c1 --label "Renamed"
  routerly connections edit c1 --api-key sk-new
  routerly connections edit c1 --no-enabled
  routerly connections edit c1 --aws-region us-west-2 --aws-access-key-id AKIA...
`)
    .action(async (id: string, opts: CredentialOpts & {
      label?: string; providerName?: string; endpoint?: string; enabled?: boolean;
    }) => {
      const body: Record<string, unknown> = {};
      if (opts.label !== undefined) body['label'] = opts.label;
      if (opts.providerName !== undefined) body['providerName'] = opts.providerName;
      if (opts.endpoint !== undefined) body['endpoint'] = opts.endpoint;
      if (opts.enabled !== undefined) body['enabled'] = opts.enabled;
      if (hasAnyCredentialFlag(opts)) {
        try {
          body['credentials'] = buildCredentialsFromOpts(opts);
        } catch {
          console.error(chalk.red('--credentials-json: invalid JSON'));
          process.exit(1);
          return;
        }
      }

      if (Object.keys(body).length === 0) {
        console.error(chalk.red('nothing to update; pass at least one field'));
        process.exit(1);
        return;
      }

      try {
        await api<ProviderConnection>('PATCH', `/api/connections/${encodeURIComponent(id)}`, body);
        console.log(chalk.green(`✓ Connection "${id}" updated.`));
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          console.error(chalk.red(`Connection "${id}" not found.`));
        } else if (err instanceof ApiError) {
          console.error(chalk.red(`API error ${err.status}: ${err.message}`));
        } else {
          console.error(chalk.red(`Error: ${(err as Error).message}`));
        }
        process.exit(1);
      }
    });

  // ── connections show ──
  cmd.command('show <id>')
    .description('Show a provider connection (credentials never printed)')
    .option('--json', 'Output as JSON')
    .addHelpText('after', `
Examples:
  routerly connections show c1
  routerly connections show c1 --json
`)
    .action(async (id: string, opts: { json?: boolean }) => {
      try {
        const connections = await api<ProviderConnection[]>('GET', '/api/connections');
        const found = connections.find(c => c.id === id);
        if (!found) {
          console.error(chalk.red(`Connection "${id}" not found.`));
          process.exit(1);
          return;
        }
        // Strip credentials client-side so they are never printed, matching `list`.
        const { credentials: _credentials, ...safe } = found;
        if (opts.json) {
          console.log(JSON.stringify(safe, null, 2));
          return;
        }
        const table = new Table();
        table.push(
          { [chalk.cyan('ID')]: safe.id },
          { [chalk.cyan('Provider')]: safe.providerId },
          ...(safe.providerName ? [{ [chalk.cyan('Provider name')]: safe.providerName }] : []),
          { [chalk.cyan('Label')]: safe.label },
          { [chalk.cyan('Endpoint')]: safe.endpoint ?? chalk.gray('-') },
          { [chalk.cyan('Enabled')]: safe.enabled ? chalk.green('yes') : chalk.gray('no') },
        );
        console.log(table.toString());
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  // ── connections remove ──
  cmd.command('remove <id>')
    .description('Remove a provider connection')
    .addHelpText('after', `
Examples:
  routerly connections remove c1
`)
    .action(async (id: string) => {
      try {
        await api<void>('DELETE', `/api/connections/${encodeURIComponent(id)}`);
        console.log(chalk.green(`✓ Connection "${id}" removed.`));
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          console.error(chalk.red(`Connection "${id}" not found.`));
        } else {
          console.error(chalk.red(`Error: ${(err as Error).message}`));
        }
        process.exit(1);
      }
    });

  // ── connections login (OpenAI account, device-code flow) ──
  interface LoginSnapshot {
    loginId: string; status: string; verificationUrl: string; userCode: string;
    expiresAt: string; interval: number; connectionId?: string; error?: string;
  }
  const printLogin = (s: LoginSnapshot, json?: boolean): void => {
    if (json) { console.log(JSON.stringify(s, null, 2)); return; }
    console.log(`Status: ${s.status}${s.connectionId ? ` (connection ${s.connectionId})` : ''}${s.error ? ` — ${s.error}` : ''}`);
  };
  const fail = (err: unknown): never => {
    console.error(chalk.red(`Error: ${(err as Error).message}`));
    process.exit(1);
  };

  cmd.command('login')
    .description('Connect an OpenAI account (ChatGPT subscription) with the device-code login')
    .option('--label <label>', 'Name of the new connection')
    .option('--connection <id>', 'Re-authenticate this existing openai-oauth connection')
    .option('--no-wait', 'Print the code and exit; check later with `connections login-status <loginId>`')
    .option('--json', 'Output as JSON')
    .addHelpText('after', `
Opens no browser: visit the printed URL on any device and enter the code.
Usage is billed against the ChatGPT subscription quota, not the OpenAI API.
Credentials are stored in the Routerly data directory (works as non-root, survives restarts).

Examples:
  routerly connections login --label "My ChatGPT"
  routerly connections login --connection c1
  routerly connections login --no-wait --json
`)
    .action(async (opts: { label?: string; connection?: string; wait: boolean; json?: boolean }) => {
      try {
        let s = await api<LoginSnapshot>('POST', '/api/oauth/openai/login', { label: opts.label, connectionId: opts.connection });
        if (!opts.wait) { printLogin(s, true); return; }
        if (!opts.json) {
          console.log(`Open ${chalk.cyan(s.verificationUrl)} and enter the code: ${chalk.bold(s.userCode)}`);
          console.log(chalk.gray('Waiting for authorization (Ctrl-C to cancel)…'));
        }
        const cancel = (): void => {
          void api('DELETE', `/api/oauth/openai/login/${encodeURIComponent(s.loginId)}`).finally(() => process.exit(130));
        };
        process.once('SIGINT', cancel);
        while (s.status === 'pending') {
          await new Promise(r => setTimeout(r, Math.max(1, s.interval) * 1000));
          s = await api<LoginSnapshot>('GET', `/api/oauth/openai/login/${encodeURIComponent(s.loginId)}`);
        }
        process.off('SIGINT', cancel);
        if (opts.json) console.log(JSON.stringify(s, null, 2));
        else if (s.status === 'completed') console.log(chalk.green(`✓ OpenAI account connected (connection ${s.connectionId}).`));
        else console.error(chalk.red(`Login ${s.status}${s.error ? `: ${s.error}` : ''}`));
        if (s.status !== 'completed') process.exit(1);
      } catch (err) { fail(err); }
    });

  cmd.command('login-status <loginId>')
    .description('Show the state of a pending OpenAI login')
    .option('--json', 'Output as JSON')
    .action(async (loginId: string, opts: { json?: boolean }) => {
      try {
        printLogin(await api<LoginSnapshot>('GET', `/api/oauth/openai/login/${encodeURIComponent(loginId)}`), opts.json);
      } catch (err) { fail(err); }
    });

  cmd.command('login-cancel <loginId>')
    .description('Cancel a pending OpenAI login')
    .action(async (loginId: string) => {
      try {
        await api('DELETE', `/api/oauth/openai/login/${encodeURIComponent(loginId)}`);
        console.log(chalk.green('✓ Login cancelled.'));
      } catch (err) { fail(err); }
    });

  cmd.command('test <id>')
    .description('Check that the credentials of an openai-oauth connection work')
    .option('--json', 'Output as JSON')
    .action(async (id: string, opts: { json?: boolean }) => {
      try {
        const r = await api<{ ok: boolean; error?: string }>('POST', '/api/test/openai-oauth', { connectionId: id });
        if (opts.json) console.log(JSON.stringify(r, null, 2));
        else if (r.ok) console.log(chalk.green('✓ Credentials valid.'));
        else console.error(chalk.red(`Credentials not valid: ${r.error ?? 'unknown error'}`));
        if (!r.ok) process.exit(1);
      } catch (err) { fail(err); }
    });

  cmd.command('models <id>')
    .description('List the models available to the account behind an openai-oauth connection')
    .option('--json', 'Output as JSON')
    .action(async (id: string, opts: { json?: boolean }) => {
      try {
        const r = await api<{ models: Array<{ id: string; displayName?: string }> }>('GET', `/api/connections/${encodeURIComponent(id)}/models`);
        if (opts.json) console.log(JSON.stringify(r.models, null, 2));
        else for (const m of r.models) console.log(m.displayName ? `${m.id}  ${chalk.gray(m.displayName)}` : m.id);
      } catch (err) { fail(err); }
    });

  return cmd;
}
