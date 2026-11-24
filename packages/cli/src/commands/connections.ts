import { Command } from 'commander';
import chalk from 'chalk';
import Table from 'cli-table3';
import { api, ApiError } from '../api.js';
import { isUsableKind, type ModelKind, type ProviderConnection, type CatalogSyncSummary, type QuotaWindowStatus } from '@routerly/shared';
import { readPrivacyArg, printPrivacy } from '../lib/privacy.js';
import { connectionNotFound, resolveConnection } from '../lib/model-status.js';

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

/** Hint printed after a sync loaded models: they arrive disabled and need an explicit enable. */
function printLoadedHint(label: string, sync: CatalogSyncSummary | undefined): void {
  if (!sync || sync.added.length === 0) return;
  console.log(`${sync.added.length} model${sync.added.length === 1 ? '' : 's'} loaded from the catalog (disabled). Enable with: routerly model enable --connection ${label} --new`);
}

function printQuota(q: ProviderConnection['quota']): void {
  console.log(`  Headers: ${q?.header === false ? chalk.gray('off') : chalk.green('on')}${q?.headerMaxAgeSec ? ` (valid ${q.headerMaxAgeSec}s)` : ''}`);
  if (!q?.declared?.length) { console.log(chalk.gray('  Declared: none')); return; }
  for (const w of q.declared) {
    console.log(`  Declared ${w.window}: ${w.used}${w.unit === 'percent' ? '%' : `/${w.limit}`} at ${w.declaredAt}${w.resetsAt ? `, resets ${w.resetsAt}` : ''}`);
  }
}

const catalogSyncLabel = (c: ProviderConnection) => (c.catalogSync ? chalk.green('on') : chalk.gray('off'));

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

type CatalogRow = { id: string; contextWindow: number; pricing: { inputPer1kTokens: number; outputPer1kTokens: number }; present: boolean; verified?: { at: string; how: string[] }; offered?: boolean | null };
const CATALOG_VERIFIED_NOTE = 'The catalog lists only verified models (real call answered, type confirmed, prices checked on the official list). To propose another model, open an issue on github.com/Inebrio/Routerly-Providers.';
const catalogOf = (connectionId: string) => api<CatalogRow[]>('GET', `/api/connections/${encodeURIComponent(connectionId)}/catalog`);
function fail(err: unknown): never {
  if (err instanceof ApiError) console.error(chalk.red(`API error ${err.status}: ${err.message}`));
  else console.error(chalk.red(`Error: ${(err as Error).message}`));
  process.exit(1);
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
          head: ['ID', 'Provider', 'Label', 'Endpoint', 'Enabled', 'Catalog sync'].map(h => chalk.cyan(h)),
        });
        for (const c of connections) {
          table.push([
            c.id,
            c.providerName ? `${c.providerId} (${c.providerName})` : c.providerId,
            c.label,
            c.endpoint ?? chalk.gray('-'),
            c.enabled ? chalk.green('yes') : chalk.gray('no'),
            catalogSyncLabel(c),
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
      .option('--endpoint <url>', 'Custom API endpoint (uses provider default if omitted)')
      .option('--privacy <json|@file>', 'Privacy metadata (retention, training, region claims): inline JSON or @path')
      .option('--quota <json|@file>', 'Real-quota sources (header, headerMaxAgeSec, declared windows): inline JSON or @path'),
  )
    .option('--enabled', 'Enable immediately (default: true)')
    .option('--no-enabled', 'Add disabled')
    .option('--catalog-sync', 'Load the provider models from the catalog, disabled (default: on, except ollama, custom, omniroute and azure-openai)')
    .option('--no-catalog-sync', 'Do not load models from the catalog')
    .option('--json', 'Output the created connection as JSON (includes the "sync" summary: added/unavailable/restored/skipped)')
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
  routerly connections add --provider-id omniroute --label "OmniRoute" --api-key sk-omni-...   # endpoint defaults to http://localhost:20128/v1
  routerly connections add --provider-id openai --api-key sk-... \\
    --privacy '{"region":{"value":"eu","source":"operator","verifiedAt":"2026-01-15"}}'
`)
    .action(async (opts: CredentialOpts & {
      providerId: string; label?: string; providerName?: string; endpoint?: string; enabled?: boolean; catalogSync?: boolean; privacy?: string; quota?: string; json?: boolean;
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

      let privacy: unknown;
      if (opts.privacy !== undefined) {
        try {
          privacy = readPrivacyArg(opts.privacy);
        } catch (err) {
          console.error(chalk.red(`--privacy: ${(err as Error).message}`));
          process.exit(1);
          return;
        }
      }

      let quota: unknown;
      if (opts.quota !== undefined) {
        try {
          quota = readPrivacyArg(opts.quota, 'quota');
        } catch (err) {
          console.error(chalk.red(`--quota: ${(err as Error).message}`));
          process.exit(1);
          return;
        }
      }

      const body = {
        providerId: opts.providerId,
        ...(opts.providerName ? { providerName: opts.providerName } : {}),
        // Omitted entirely when not given: the server names the connection after its provider.
        ...(opts.label ? { label: opts.label } : {}),
        credentials,
        ...(opts.endpoint ? { endpoint: opts.endpoint } : {}),
        enabled,
        ...(privacy !== undefined ? { privacy } : {}),
        ...(quota !== undefined ? { quota } : {}),
        // Omitted when not given: the server picks the default for the provider.
        ...(opts.catalogSync !== undefined ? { catalogSync: opts.catalogSync } : {}),
      };

      try {
        const created = await api<ProviderConnection & { sync?: CatalogSyncSummary }>('POST', '/api/connections', body);
        if (opts.json) {
          const { credentials: _c, ...safe } = created as ProviderConnection & { credentials?: unknown };
          console.log(JSON.stringify(safe, null, 2));
          return;
        }
        console.log(chalk.green(`✓ Connection "${created.label}" added (id: ${created.id}).`));
        printLoadedHint(created.label, created.sync);
      } catch (err) {
        if (err instanceof ApiError) console.error(chalk.red(`API error ${err.status}: ${err.message}`));
        else console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  // ── connections edit ──
  addCredentialOptions(
    cmd.command('edit <idOrLabel>')
      .description('Edit a provider connection (only the fields you pass are changed)')
      .option('--label <label>', 'Display label for this connection')
      .option('--provider-name <name>', 'Upstream provider behind a custom connection (e.g. deepseek)')
      .option('--endpoint <url>', 'Custom API endpoint')
      .option('--privacy <json|@file>', 'Replace the privacy metadata (retention, training, region claims): inline JSON or @path')
      .option('--clear-privacy', 'Remove the privacy metadata')
      .option('--quota <json|@file>', 'Replace the real-quota sources (header, headerMaxAgeSec, declared windows): inline JSON or @path')
      .option('--clear-quota', 'Remove the real-quota sources (back to the default: headers on, nothing declared)'),
  )
    .option('--enabled', 'Enable the connection: its enabled models return to routing')
    .option('--no-enabled', 'Disable the connection: ALL its models leave routing and execution (gateway, passthrough, compactor); nothing is deleted, --enabled brings everything back')
    .option('--catalog-sync', 'Track the provider catalog: load new models (disabled) and flag withdrawn ones')
    .option('--no-catalog-sync', 'Stop tracking the provider catalog (existing models are kept)')
    .addHelpText('after', `
Examples:
  routerly connections edit c1 --label "Renamed"
  routerly connections edit c1 --api-key sk-new
  routerly connections edit c1 --no-enabled
  routerly connections edit c1 --catalog-sync
  routerly connections edit c1 --aws-region us-west-2 --aws-access-key-id AKIA...
  routerly connections edit c1 --privacy @privacy.json
  routerly connections edit c1 --clear-privacy
  routerly connections edit c1 --quota '{"header":true,"declared":[{"window":"unified-7d","unit":"percent","used":40,"declaredAt":"2026-01-15T10:00:00Z"}]}'
  routerly connections edit c1 --clear-quota
`)
    .action(async (idOrLabel: string, opts: CredentialOpts & {
      label?: string; providerName?: string; endpoint?: string; enabled?: boolean; catalogSync?: boolean; privacy?: string; clearPrivacy?: boolean; quota?: string; clearQuota?: boolean;
    }) => {
      const body: Record<string, unknown> = {};
      if (opts.quota !== undefined && opts.clearQuota) {
        console.error(chalk.red('--quota and --clear-quota are mutually exclusive.'));
        process.exit(1);
        return;
      }
      if (opts.clearQuota) body['quota'] = null;
      else if (opts.quota !== undefined) {
        try {
          body['quota'] = readPrivacyArg(opts.quota, 'quota');
        } catch (err) {
          console.error(chalk.red(`--quota: ${(err as Error).message}`));
          process.exit(1);
          return;
        }
      }
      if (opts.privacy !== undefined && opts.clearPrivacy) {
        console.error(chalk.red('--privacy and --clear-privacy are mutually exclusive.'));
        process.exit(1);
        return;
      }
      if (opts.clearPrivacy) body['privacy'] = null;
      else if (opts.privacy !== undefined) {
        try {
          body['privacy'] = readPrivacyArg(opts.privacy);
        } catch (err) {
          console.error(chalk.red(`--privacy: ${(err as Error).message}`));
          process.exit(1);
          return;
        }
      }
      if (opts.label !== undefined) body['label'] = opts.label;
      if (opts.providerName !== undefined) body['providerName'] = opts.providerName;
      if (opts.endpoint !== undefined) body['endpoint'] = opts.endpoint;
      if (opts.enabled !== undefined) body['enabled'] = opts.enabled;
      if (opts.catalogSync !== undefined) body['catalogSync'] = opts.catalogSync;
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
        const { id } = await resolveConnection(idOrLabel);
        const updated = await api<(ProviderConnection & { sync?: CatalogSyncSummary }) | undefined>('PATCH', `/api/connections/${encodeURIComponent(id)}`, body);
        console.log(chalk.green(`✓ Connection "${idOrLabel}" updated.`));
        printLoadedHint(updated?.label ?? idOrLabel, updated?.sync);
        if (opts.enabled === false) console.log(chalk.yellow('Disabled: every model of this connection is out of routing; routers with no other candidate answer with an error. Nothing was deleted. Undo with: connections edit <id> --enabled'));
        else if (opts.enabled === true) console.log('Enabled: the enabled models of this connection are back in routing.');
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          console.error(chalk.red(`Error: ${connectionNotFound(idOrLabel)}`));
        } else if (err instanceof ApiError) {
          console.error(chalk.red(`API error ${err.status}: ${err.message}`));
        } else {
          console.error(chalk.red(`Error: ${(err as Error).message}`));
        }
        process.exit(1);
      }
    });

  // ── connections show ──
  cmd.command('show <idOrLabel>')
    .description('Show a provider connection (credentials never printed)')
    .option('--json', 'Output as JSON')
    .addHelpText('after', `
Examples:
  routerly connections show c1
  routerly connections show c1 --json
`)
    .action(async (idOrLabel: string, opts: { json?: boolean }) => {
      try {
        const connections = await api<ProviderConnection[]>('GET', '/api/connections');
        const found = connections.find(c => c.id === idOrLabel) ?? connections.find(c => c.label === idOrLabel);
        if (!found) {
          console.error(chalk.red(`Error: ${connectionNotFound(idOrLabel)}`));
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
          { [chalk.cyan('Catalog sync')]: catalogSyncLabel(safe as ProviderConnection) },
        );
        console.log(table.toString());
        console.log(chalk.bold('\nPrivacy:'));
        printPrivacy(safe.privacy);
        console.log(chalk.bold('\nQuota sources:'));
        printQuota((safe as ProviderConnection).quota);
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  // ── connections sync ──
  cmd.command('sync <idOrLabel>')
    .description('Re-sync one connection with the provider catalog (needs catalog sync on)')
    .option('--json', 'Output the sync summary as JSON')
    .addHelpText('after', `
Examples:
  routerly connections sync openai
  routerly connections sync c1 --json
`)
    .action(async (idOrLabel: string, opts: { json?: boolean }) => {
      try {
        const conn = await resolveConnection(idOrLabel);
        const sync = await api<CatalogSyncSummary>('POST', `/api/connections/${encodeURIComponent(conn.id)}/sync`);
        if (opts.json) {
          console.log(JSON.stringify(sync, null, 2));
          return;
        }
        if (!sync.catalogAvailable) {
          console.log(chalk.yellow(`The catalog has no models for "${conn.label ?? idOrLabel}"; nothing changed.`));
          return;
        }
        console.log(chalk.green(`✓ Connection "${conn.label ?? idOrLabel}" synced: ${sync.added.length} added, ${sync.unavailable.length} unavailable, ${sync.restored.length} restored, ${sync.skipped.length} skipped.`));
        if (sync.added.length) console.log(`  Added:       ${sync.added.join(', ')}`);
        if (sync.unavailable.length) console.log(`  Unavailable: ${sync.unavailable.join(', ')}`);
        if (sync.restored.length) console.log(`  Restored:    ${sync.restored.join(', ')}`);
        if (sync.skipped.length) console.log(`  Skipped:     ${sync.skipped.map(s => `${s.upstreamModelId} (${s.reason})`).join(', ')}`);
        if (sync.notVerified) console.log(chalk.gray(`  ${sync.notVerified} catalog model${sync.notVerified === 1 ? ' is' : 's are'} not verified and ${sync.notVerified === 1 ? 'was' : 'were'} not proposed.`));
        for (const u of sync.upstream ?? []) {
          if (u.status === 'error') console.log(chalk.yellow(`  Provider list not read (${u.error ?? 'error'}): presence not verified, nothing marked unavailable.`));
          else if (u.status === 'unsupported') console.log(chalk.gray('  This provider has no model list: presence is not verified.'));
        }
        printLoadedHint(conn.label ?? idOrLabel, sync);
      } catch (err) {
        if (err instanceof ApiError && err.status === 400 && err.message === 'catalog_sync_disabled') {
          console.error(chalk.red(`Catalog sync is off for "${idOrLabel}". Turn it on with: routerly connections edit ${idOrLabel} --catalog-sync`));
        } else if (err instanceof ApiError) {
          console.error(chalk.red(`API error ${err.status}: ${err.message}`));
        } else {
          console.error(chalk.red(`Error: ${(err as Error).message}`));
        }
        process.exit(1);
      }
    });

  // ── connections models ──
  cmd.command('models <idOrLabel>')
    .description("List the models the provider itself says it serves, with their type, whether the catalog prices them and whether they are registered")
    .option('--refresh', 'Read the provider again instead of using the 10-minute cache')
    .option('--json', 'Output as JSON')
    .addHelpText('after', `
Examples:
  routerly connections models openai
  routerly connections models omniroute --refresh --json
Type tells what the model is for (chat, embedding, realtime, audio, image...): only chat, embedding and decision models can be used by a router.
Providers without a model list (Bedrock, Vertex, Azure, OAuth, web) answer with an error.
Register one from the catalog: routerly connections import <connection> <model>
Without a catalog entry: routerly model add --id <name>/<model> --provider custom --connection <connection> --input-price 0 --output-price 0
`)
    .action(async (idOrLabel: string, opts: { json?: boolean; refresh?: boolean }) => {
      try {
        const conn = await resolveConnection(idOrLabel);
        const res = await api<{ models: { id: string; ownedBy?: string; kind: string; inCatalog: boolean; configured: boolean; instanceId?: string }[]; source: string }>(
          'GET', `/api/connections/${encodeURIComponent(conn.id)}/models${opts.refresh ? '?refresh=1' : ''}`);
        if (opts.json) {
          console.log(JSON.stringify(res, null, 2));
          return;
        }
        if (res.models.length === 0) {
          console.log(chalk.yellow(`The provider of "${conn.label ?? idOrLabel}" lists no models.`));
          return;
        }
        const table = new Table({ head: ['Model', 'Type', 'Owned by', 'In catalog', 'Registered'].map(h => chalk.cyan(h)) });
        for (const m of res.models) {
          table.push([m.id, isUsableKind(m.kind as ModelKind) ? m.kind : chalk.gray(`${m.kind} (not usable)`), m.ownedBy ?? chalk.gray('-'),
            m.inCatalog ? chalk.green('yes') : chalk.gray('no'), m.configured ? chalk.green('yes') : chalk.gray('no')]);
        }
        console.log(table.toString());
        const usable = res.models.filter(m => isUsableKind(m.kind as ModelKind)).length;
        console.log(chalk.gray(`\n${res.models.length} models, ${usable} usable by a router, ${res.models.filter(m => m.configured).length} registered.`));
      } catch (err) {
        if (err instanceof ApiError && err.message.includes('no model list')) {
          console.error(chalk.yellow(`The provider of "${idOrLabel}" cannot list its models. See the catalog instead: routerly connections catalog ${idOrLabel}`));
        } else if (err instanceof ApiError) console.error(chalk.red(`API error ${err.status}: ${err.message}`));
        else console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  // ── connections quota ──
  cmd.command('quota <idOrLabel>')
    .description('Show the real-quota windows of a connection with their source (header, declared, measured) and whether it is stale')
    .option('--json', 'Output as JSON')
    .addHelpText('after', `
Examples:
  routerly connections quota c1
  routerly connections quota c1 --json
Sources are tried in order: header, declared, measured. A value past its validity is skipped (stale).
`)
    .action(async (idOrLabel: string, opts: { json?: boolean }) => {
      try {
        const conn = await resolveConnection(idOrLabel);
        const res = await api<{ windows: QuotaWindowStatus[] }>('GET', `/api/connections/${encodeURIComponent(conn.id)}/quota`);
        if (opts.json) {
          console.log(JSON.stringify(res, null, 2));
          return;
        }
        if (res.windows.length === 0) {
          console.log(chalk.yellow(`No quota window known for "${conn.label ?? idOrLabel}" (no header seen, nothing declared, no model limit with a provider window).`));
          return;
        }
        const table = new Table({ head: ['Window', 'Kind', 'Used', 'Limit', 'Remaining', 'Resets', 'Source', 'Read'].map(h => chalk.cyan(h)) });
        for (const w of res.windows) {
          table.push([w.window, w.kind, `${+w.used.toFixed(4)} ${w.unit}`, `${w.limit}`, `${+w.remaining.toFixed(4)}`, w.resetsAt ?? chalk.gray('-'),
            w.stale ? `${w.origin} ${chalk.yellow('(stale)')}` : w.origin, w.readAt]);
        }
        console.log(table.toString());
      } catch (err) {
        if (err instanceof ApiError) console.error(chalk.red(`API error ${err.status}: ${err.message}`));
        else console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  // ── connections catalog ──
  cmd.command('catalog <idOrLabel>')
    .description("List the built-in catalog models of a connection's provider, marking those already on the connection")
    .option('--json', 'Output raw JSON (entries with `present` and `offered`)')
    .addHelpText('after', `
"Offered" says whether the provider itself serves the model ("unknown" when its model list cannot be read). The catalog only
enriches prices and context: a model the provider does not offer cannot be imported.
A provider without a catalog (custom, azure-openai...) answers with an error: list its upstream models with:
  routerly connections models <connection>
Import some of them with: routerly connections import <connection> <model...>
`)
    .action(async (idOrLabel: string, opts: { json?: boolean }) => {
      try {
        const conn = await resolveConnection(idOrLabel);
        const entries = await catalogOf(conn.id);
        if (opts.json) { console.log(JSON.stringify(entries, null, 2)); return; }
        const table = new Table({ head: ['Model', 'Context', 'Input /1K', 'Output /1K', 'Verified', 'Offered', 'On connection'].map(h => chalk.cyan(h)) });
        for (const e of entries) {
          const offered = e.offered === true ? chalk.green('yes') : e.offered === false ? chalk.red('no') : chalk.gray('unknown');
          table.push([e.id, e.contextWindow ? `${Math.round(e.contextWindow / 1000)}k` : '—', String(e.pricing.inputPer1kTokens), String(e.pricing.outputPer1kTokens), e.verified ? `${e.verified.at} (${e.verified.how.join('+')})` : '—', offered, e.present ? chalk.green('yes') : 'no']);
        }
        console.log(table.toString());
        console.log(chalk.gray(`\n${entries.length} models, ${entries.filter(e => e.present).length} already on "${conn.label ?? idOrLabel}".`));
        console.log(chalk.gray(CATALOG_VERIFIED_NOTE));
      } catch (err) { fail(err); }
    });

  // ── connections import ──
  cmd.command('import <idOrLabel> [models...]')
    .description('Import catalog models into a connection, several at once (list them with: routerly connections catalog <connection>)')
    .option('--all', 'Import every catalog model the connection does not have yet')
    .option('--no-enable', 'Create the models disabled (default: enabled)')
    .option('--json', 'Output the result as JSON ({ added, skipped })')
    .addHelpText('after', `
Examples:
  routerly connections import openai gpt-4o gpt-4o-mini
  routerly connections import openai --all --no-enable
  routerly connections import c1 claude-sonnet-4-5 --json
Models already on the connection, unknown to the catalog or whose id is taken are skipped; the others are still imported.
`)
    .action(async (idOrLabel: string, models: string[], opts: { all?: boolean; enable: boolean; json?: boolean }) => {
      let nothing = false;
      try {
        if (!!opts.all === !!models.length) throw new Error(opts.all ? 'Give model ids or --all, not both.' : 'Give at least one model id, or --all.');
        const conn = await resolveConnection(idOrLabel);
        const chosen = opts.all ? (await catalogOf(conn.id)).filter(e => !e.present).map(e => e.id) : models;
        const res = chosen.length === 0 ? { added: [], skipped: [] } : await api<{ added: string[]; skipped: { upstreamModelId: string; reason: string }[] }>(
          'POST', `/api/connections/${encodeURIComponent(conn.id)}/models/import`, { models: chosen, enabled: opts.enable });
        if (opts.json) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          console.log(chalk.green(`✓ ${res.added.length} model${res.added.length === 1 ? '' : 's'} imported into "${conn.label ?? idOrLabel}"${opts.enable ? '' : ' (disabled)'}.`));
          if (res.added.length) console.log(`  Added:   ${res.added.join(', ')}`);
          if (res.skipped.length) console.log(`  Skipped: ${res.skipped.map(s => `${s.upstreamModelId} (${s.reason})`).join(', ')}`);
          if (res.skipped.some(s => s.reason === 'not_verified')) console.log(chalk.gray(`  not_verified: the catalog lists the model but has not verified it; add it with "routerly model add" instead. ${CATALOG_VERIFIED_NOTE}`));
        }
        nothing = res.added.length === 0;
      } catch (err) { fail(err); }
      if (nothing) process.exit(1);
    });

  // ── connections remove ──
  cmd.command('remove <idOrLabel>')
    .description('Remove a provider connection')
    .addHelpText('after', `
Examples:
  routerly connections remove c1
  routerly connections remove "My OpenAI"   # by label
`)
    .action(async (idOrLabel: string) => {
      try {
        const { id } = await resolveConnection(idOrLabel);
        await api<void>('DELETE', `/api/connections/${encodeURIComponent(id)}`);
        console.log(chalk.green(`✓ Connection "${idOrLabel}" removed.`));
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          console.error(chalk.red(`Error: ${connectionNotFound(idOrLabel)}`));
        } else {
          console.error(chalk.red(`Error: ${(err as Error).message}`));
        }
        process.exit(1);
      }
    });

  return cmd;
}
