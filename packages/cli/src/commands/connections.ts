import { Command, Option } from 'commander';
import chalk from 'chalk';
import Table from 'cli-table3';
import { api, ApiError } from '../api.js';
import { isQuotaModel, SELECTABLE_KINDS, type ProviderConnection, type ConnectionPause, type ConnectionQuota, type ProviderQuotaReadConfig, type ProviderReadStatus, type CatalogSyncSummary, type QuotaCost, type QuotaWindowStatus, type QuotaWeights, type EffectiveQuotaWeight, type EffectiveQuotaWeights } from '@routerly/shared';
import { readPrivacyArg, printPrivacy } from '../lib/privacy.js';
import { connectionNotFound, resolveConnection } from '../lib/model-status.js';
import { fmtTime } from './resilience.js';
import { priceCell } from './model.js';

const localTime = (iso: string): string => fmtTime(Date.parse(iso));

/** Used part of a window in its own unit: percent, or used/limit with the unit (requests, tokens...). */
function windowAmount(w: QuotaWindowStatus): string {
  return w.unit === 'percent' ? `${+w.used.toFixed(1)}%` : `${+w.used.toFixed(4)}/${w.limit} ${w.unit}`;
}

/** `cap 80% · pace 6.5%/h · reduced: 30% of requests pass`: what the router's quota-throttle applies to a window. */
function throttleLine(t: NonNullable<QuotaWindowStatus['throttle']>): string {
  return [`cap ${t.cap}%`, t.pacePerHour !== undefined && `pace ${+t.pacePerHour.toFixed(1)}%/h`,
    t.grant !== undefined && t.grant < 1 && `reduced: ${Math.round(t.grant * 100)}% of requests pass`].filter(Boolean).join(' · ');
}

/** `--router <id|name>` as the query of the quota reads. A name the caller cannot list goes as given: the service resolves it among all routers and answers 403 or 404. */
async function routerQuery(value: string): Promise<string> {
  const routers = await api<{ id: string; name: string }[]>('GET', '/api/routers');
  const found = routers.find(r => r.id === value || r.name === value);
  return `routerId=${encodeURIComponent(found?.id ?? value)}`;
}

/** `Paused until <local> · window <w> · source <s>[ · models: a, b]` (ROUT-1277). */
function pauseLine(p: ConnectionPause): string {
  return [`Paused until ${localTime(p.until)}`, p.window && `window ${p.window}`, `source ${p.source}`, p.modelIds && `models: ${p.modelIds.join(', ')}`]
    .filter(Boolean).join(' · ');
}

/** Paused-until cell: absent field = state unknown (resilience module off), never "not paused". */
function pauseCell(p: ConnectionPause | null | undefined): string {
  if (p === undefined) return chalk.gray('unknown');
  if (p === null) return chalk.gray('-');
  return chalk.yellow(localTime(p.until) + (p.scope === 'models' ? ` (models: ${p.modelIds?.length ?? 0})` : ''));
}

/** Endpoint the connection uses: its own, else the provider default the server resolved. */
function endpointOf(c: { endpoint?: string; resolvedEndpoint?: string }): string {
  return c.endpoint || c.resolvedEndpoint || chalk.gray('-');
}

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

const alertsLine = (alertAt?: number[]) => alertAt?.length ? `Alerts at: ${alertAt.map((p) => `${p}%`).join(', ')}` : 'Alerts: off';

function printQuota(q: ProviderConnection['quota']): void {
  console.log(`  ${alertsLine(q?.alertAt)}`);
  console.log(`  Headers: ${q?.header === false ? chalk.gray('off') : chalk.green('on')}${q?.headerMaxAgeSec ? ` (valid ${q.headerMaxAgeSec}s)` : ''}`);
  if (q?.freeWindow) console.log(`  Free quota window: ${q.freeWindow}`);
  console.log(`  Provider read: ${q?.provider?.enabled ? `${chalk.green('on')}, every ${q.provider.intervalSec ?? 60} s` : chalk.gray('off')}`);
  if (!q?.declared?.length) { console.log(chalk.gray('  Declared: none')); return; }
  for (const w of q.declared) {
    console.log(`  Declared ${w.window}: ${w.used}${w.unit === 'percent' ? '%' : `/${w.limit}`} at ${w.declaredAt}${w.resetsAt ? `, resets ${w.resetsAt}` : ''}`);
  }
}

const weightLabel = (w: EffectiveQuotaWeight) =>
  w.value === null ? 'n/a' : `${w.value} (${w.origin}${w.priceProvider ? `, ${w.priceProvider}` : ''})`;

/** Effective quota weights of each model (ROUT-1258): set on the connection, from the model price, or n/a. */
function printQuotaWeights(weights: EffectiveQuotaWeights[], quotaModel: boolean): void {
  const notUsed = quotaModel ? '' : 'not used: pay-per-use connection';
  if (weights.length === 0) { console.log(chalk.gray(`  Quota weights${notUsed ? ` (${notUsed})` : ''}: no models`)); return; }
  console.log(`  Quota weights (per model, relative to input${notUsed ? `; ${notUsed}` : ''}):`);
  for (const w of weights) {
    console.log(`    ${w.modelId}  input ${weightLabel(w.input)}  output ${weightLabel(w.output)}  cache read ${weightLabel(w.cacheRead)}  cache write ${weightLabel(w.cacheWrite)}`);
  }
}

const catalogSyncLabel = (c: ProviderConnection) => (c.catalogSync ? chalk.green('on') : chalk.gray('off'));

/** Quota-based flag (ROUT-1059): `auto` = decided by the provider and the declared windows. */
const quotaBasedLabel = (c: ProviderConnection) => (c.quotaBased === true ? 'yes' : c.quotaBased === false ? 'no (pay-per-use)' : 'auto (by provider and declared windows)');

/** Equivalent price the `cheapest` and `decision` policies read for a quota connection (ROUT-1061). */
function quotaCostLabel(c: ProviderConnection): string {
  if (c.quotaCost) return `$${c.quotaCost.inputPerMillion} input / $${c.quotaCost.outputPerMillion} output per 1M tokens${isQuotaModel(c) ? '' : ' (not used: pay-per-use connection)'}`;
  return isQuotaModel(c) ? 'public list price of each model' : 'not used (pay-per-use connection: model prices apply)';
}

type QuotaCostOpts = { quotaCostInput?: string; quotaCostOutput?: string };

/** `--quota-cost-input` and `--quota-cost-output` go together; undefined when neither is passed. Throws on bad input. */
function readQuotaCost(opts: QuotaCostOpts): QuotaCost | undefined {
  if (opts.quotaCostInput === undefined && opts.quotaCostOutput === undefined) return undefined;
  if (opts.quotaCostInput === undefined || opts.quotaCostOutput === undefined) throw new Error('--quota-cost-input and --quota-cost-output must be given together.');
  const price = (flag: string, raw: string): number => {
    const n = raw.trim() === '' ? NaN : Number(raw);
    if (!Number.isFinite(n) || n < 0) throw new Error(`${flag} must be a number >= 0 (USD per 1M tokens).`);
    return n;
  };
  return { inputPerMillion: price('--quota-cost-input', opts.quotaCostInput), outputPerMillion: price('--quota-cost-output', opts.quotaCostOutput) };
}

/** The two price flags shared by `add` and `edit`. */
function addQuotaCostOptions(c: Command): Command {
  return c
    .option('--quota-cost-input <usd>', 'Equivalent input price (USD per 1M tokens) the cheapest and decision policies read for the quota models; needs --quota-cost-output. Default: the public price of each model')
    .option('--quota-cost-output <usd>', 'Equivalent output price (USD per 1M tokens); needs --quota-cost-input');
}

/** Attach the provider-aware credential flags shared by `add` and `edit`. */
function addCredentialOptions(c: Command): Command {
  return c
    .option('--api-key <key>', 'API key credential (stored plaintext; file permissions protect it). OAuth token: paste it whole, no spaces or line breaks inside')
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

type ProviderFlags = { quotaProvider?: string; quotaProviderInterval?: string };

/** `quota.provider` as far as the flags say (ROUT-1369); undefined when neither is passed. Throws on bad input. */
function readProviderFlags(opts: ProviderFlags): ProviderQuotaReadConfig | undefined {
  const { quotaProvider: on, quotaProviderInterval: interval } = opts;
  if (on !== undefined && on !== 'on' && on !== 'off') throw new Error('--quota-provider must be on or off');
  if (interval !== undefined && !/^\d+$/.test(interval)) throw new Error('--quota-provider-interval must be a whole number of seconds');
  if (on === undefined && interval === undefined) return undefined;
  return { ...(on !== undefined ? { enabled: on === 'on' } : {}), ...(interval !== undefined ? { intervalSec: Number(interval) } : {}) };
}

const addProviderFlags = (c: Command): Command => c
  .option('--quota-provider <on|off>', "Read the provider's own quota on a timer (off by default); the rest of the quota is kept")
  .option('--quota-provider-interval <seconds>', 'Seconds between two reads of the provider quota (30-3600, default 60); the rest of the quota is kept');

/** The 400 of add and edit names the invalid fields. */
function printFields(err: ApiError): void {
  for (const f of (err.body as { fields?: { path: string; message: string }[] } | undefined)?.fields ?? []) {
    console.error(chalk.red(`  ${f.path}: ${f.message}`));
  }
}

type QuotaRead = { windows: QuotaWindowStatus[]; providerRead?: ProviderReadStatus };

function providerReadLine(r: ProviderReadStatus): string {
  if (r.state === 'disabled' || r.state === 'unsupported') return `Provider read: ${r.state}`;
  return `Provider read: ${r.state} · last ${r.lastReadAt ? localTime(r.lastReadAt) : '-'} · next ${r.nextReadAt ? localTime(r.nextReadAt) : '-'} · error ${r.errorCategory ?? 'none'}`;
}

function printWindows(res: QuotaRead, name: string): void {
  if (res.providerRead) console.log(providerReadLine(res.providerRead));
  if (res.windows.length === 0) {
    console.log(chalk.yellow(`No quota window known for "${name}" (no provider read, no header seen, nothing declared, no model limit with a provider window).`));
    return;
  }
  // The column appears only when a router's quota-throttle marks a window (`--router`).
  const marked = res.windows.some(w => w.throttle);
  const table = new Table({ head: ['Window', 'Kind', 'Used', 'Limit', 'Remaining', 'Resets', 'Source', 'Read', ...(marked ? ['Throttle'] : [])].map(h => chalk.cyan(h)) });
  for (const w of res.windows) {
    table.push([w.window, w.kind, `${+w.used.toFixed(4)} ${w.unit}`, `${w.limit}`, `${+w.remaining.toFixed(4)}`, w.resetsAt ? localTime(w.resetsAt) : chalk.gray('-'),
      w.stale ? `${w.origin} ${chalk.yellow('(stale)')}` : w.origin, w.readAt, ...(marked ? [w.throttle ? throttleLine(w.throttle) : chalk.gray('-')] : [])]);
  }
  console.log(table.toString());
}

type CatalogRow = { id: string; contextWindow: number; pricing: { inputPer1kTokens: number; outputPer1kTokens: number } | null; present: boolean; kind?: string; billing?: 'subscription' };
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
    .option('--router <id|name>', "Only the connections this router can call, with what its quota-throttle policy applies (also needs router:read)")
    .addHelpText('after', `
Examples:
  routerly connections list
  routerly connections list --json
  routerly connections list --router production
`)
    .action(async (opts: { json?: boolean; router?: string }) => {
      try {
        type Listed = ProviderConnection & { windows?: QuotaWindowStatus[]; pause?: ConnectionPause | null };
        const query = opts.router === undefined ? '' : `&${await routerQuery(opts.router)}`;
        const connections = await api<Listed[]>('GET', `/api/connections?quota=1${query}`);
        if (opts.json) {
          // ponytail: server already redacts credentials, but strip client-side too so
          // "credentials never printed" is a CLI-level guarantee, not just server trust.
          const safe = connections.map(({ credentials: _credentials, ...rest }) => rest);
          console.log(JSON.stringify(safe, null, 2));
          return;
        }
        if (connections.length === 0) {
          console.log(chalk.yellow(opts.router === undefined
            ? 'No connections configured yet. Use `routerly connections add` to add one.'
            : `Router "${opts.router}" has no connection to show.`));
          return;
        }
        const table = new Table({
          head: ['ID', 'Provider', 'Label', 'Endpoint', 'Enabled', 'Catalog sync', 'Quota', 'Paused until'].map(h => chalk.cyan(h)),
        });
        for (const c of connections) {
          table.push([
            c.id,
            c.providerName ? `${c.providerId} (${c.providerName})` : c.providerId,
            c.label,
            endpointOf(c),
            c.enabled ? chalk.green('yes') : chalk.gray('no'),
            catalogSyncLabel(c),
            c.windows?.length ? c.windows.map(w => `${w.window} ${windowAmount(w)}${w.resetsAt ? ` · reset ${localTime(w.resetsAt)}` : ''}${w.throttle ? `\n  ${throttleLine(w.throttle)}` : ''}`).join('\n') : chalk.gray('no reading'),
            pauseCell(c.pause),
          ]);
        }
        console.log(table.toString());
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  // ── connections add ──
  addProviderFlags(addQuotaCostOptions(addCredentialOptions(
    cmd.command('add')
      .description('Add a provider connection')
      .requiredOption('--provider-id <id>', 'Provider ID (e.g. openai, anthropic, ollama, ollama-cloud, minimax, bedrock, typesafe)')
      .option('--label <label>', 'Unique name for this connection (default: generated from the provider, e.g. openai-2)')
      .option('--provider-name <name>', 'Upstream provider behind a custom connection (e.g. deepseek); used as the model ID prefix')
      .option('--endpoint <url>', 'Custom API endpoint (uses provider default if omitted)')
      .option('--privacy <json|@file>', 'Privacy metadata (retention, training, region claims): inline JSON or @path')
      .option('--quota <json|@file>', 'Real-quota sources (header, headerMaxAgeSec, declared windows, freeWindow, weights, provider read, alertAt: percentages 1-100 that raise an alert): inline JSON or @path'),
  )))
    .option('--quota-based', 'Its models draw on a quota (a plan, a subscription): they go last on routers with quota last resort')
    .option('--no-quota-based', 'Its models are pay-per-use, even on a subscription provider or with a declared non-rolling window')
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
  routerly connections add --provider-id ollama-cloud --api-key <key from ollama.com/settings/keys>
  routerly connections add --provider-id minimax --api-key <key from platform.minimax.io>
  routerly connections add --provider-id bedrock --label "AWS Bedrock" \\
    --aws-region us-east-1 --aws-access-key-id AKIA... --aws-secret-access-key ...
  routerly connections add --provider-id anthropic --label "Anthropic" \\
    --credentials-json '{"apiKey":"sk-ant-..."}'
  routerly connections add --provider-id custom --provider-name deepseek --label "DeepSeek" \\
    --endpoint https://api.deepseek.com/v1 --api-key sk-...
  routerly connections add --provider-id anthropic-oauth --api-key <setup token> --quota-cost-input 15 --quota-cost-output 75
  routerly connections add --provider-id omniroute --label "OmniRoute" --api-key sk-omni-...   # endpoint defaults to http://localhost:20128/v1
  routerly connections add --provider-id openai --api-key sk-... \\
    --privacy '{"region":{"value":"eu","source":"operator","verifiedAt":"2026-01-15"}}'
`)
    .action(async (opts: CredentialOpts & QuotaCostOpts & ProviderFlags & {
      providerId: string; label?: string; providerName?: string; endpoint?: string; enabled?: boolean; catalogSync?: boolean; privacy?: string; quota?: string; quotaBased?: boolean; json?: boolean;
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

      try {
        const provider = readProviderFlags(opts);
        if (provider) {
          const base = (quota ?? {}) as ConnectionQuota;
          quota = { ...base, provider: { ...base.provider, ...provider } };
        }
      } catch (err) {
        console.error(chalk.red((err as Error).message));
        process.exit(1);
        return;
      }

      let quotaCost: QuotaCost | undefined;
      try {
        quotaCost = readQuotaCost(opts);
      } catch (err) {
        console.error(chalk.red((err as Error).message));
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
        ...(privacy !== undefined ? { privacy } : {}),
        ...(quota !== undefined ? { quota } : {}),
        // Omitted when not given: the server picks the default for the provider.
        ...(opts.catalogSync !== undefined ? { catalogSync: opts.catalogSync } : {}),
        ...(opts.quotaBased !== undefined ? { quotaBased: opts.quotaBased } : {}),
        ...(quotaCost !== undefined ? { quotaCost } : {}),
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
        if (err instanceof ApiError) { console.error(chalk.red(`API error ${err.status}: ${err.message}`)); printFields(err); }
        else console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  // ── connections edit ──
  addProviderFlags(addQuotaCostOptions(addCredentialOptions(
    cmd.command('edit <idOrLabel>')
      .description('Edit a provider connection (only the fields you pass are changed)')
      .option('--label <label>', 'Display label for this connection')
      .option('--provider-name <name>', 'Upstream provider behind a custom connection (e.g. deepseek)')
      .option('--endpoint <url>', 'Custom API endpoint')
      .option('--privacy <json|@file>', 'Replace the privacy metadata (retention, training, region claims): inline JSON or @path')
      .option('--clear-privacy', 'Remove the privacy metadata')
      .option('--quota <json|@file>', 'Replace the whole real-quota object (header, headerMaxAgeSec, declared windows, freeWindow, weights, provider, alertAt): inline JSON or @path; a field left out is removed')
      .option('--clear-quota', 'Remove the real-quota sources and the quota weights (back to the default: headers on, nothing declared)')
      .option('--quota-weights <json|@file>', 'Replace only the quota weights, relative to input ({"input","output","cacheRead","cacheWrite"}, numbers >= 0; a component left out = from the model price); the rest of the quota is kept')
      .option('--clear-quota-weights', 'Remove only the quota weights: every component comes from the model price again'),
  )))
    .option('--clear-quota-cost', 'Remove the equivalent price: the cheapest and decision policies use the public price of each model again')
    .option('--quota-based', 'Its models draw on a quota (a plan, a subscription): they go last on routers with quota last resort')
    .option('--no-quota-based', 'Its models are pay-per-use, even on a subscription provider or with a declared non-rolling window')
    .option('--clear-quota-based', 'Forget the explicit quota flag: decided by the provider and the declared windows again')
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
  routerly connections edit c1 --quota '{"declared":[...],"alertAt":[50,80]}'   # alert at 50% and 80% of a quota window
  routerly connections edit c1 --clear-quota
  routerly connections edit c1 --quota-weights '{"output":5,"cacheRead":0.1}'
  routerly connections edit c1 --clear-quota-weights
  routerly connections edit c1 --quota-provider on --quota-provider-interval 120
  routerly connections edit c1 --quota-cost-input 15 --quota-cost-output 75
  routerly connections edit c1 --clear-quota-cost
`)
    .action(async (idOrLabel: string, opts: CredentialOpts & QuotaCostOpts & ProviderFlags & {
      clearQuotaCost?: boolean;
      label?: string; providerName?: string; endpoint?: string; enabled?: boolean; catalogSync?: boolean; privacy?: string; clearPrivacy?: boolean; quota?: string; clearQuota?: boolean; quotaBased?: boolean; clearQuotaBased?: boolean;
      quotaWeights?: string; clearQuotaWeights?: boolean;
    }) => {
      const body: Record<string, unknown> = {};
      // Weights live inside `quota`, which PATCH replaces whole: they are merged onto the stored quota below.
      let weights: QuotaWeights | null | undefined;
      if ([opts.quota !== undefined || opts.clearQuota, opts.quotaWeights !== undefined, opts.clearQuotaWeights].filter(Boolean).length > 1) {
        console.error(chalk.red('--quota/--clear-quota, --quota-weights and --clear-quota-weights are mutually exclusive.'));
        process.exit(1);
        return;
      }
      if (opts.clearQuotaWeights) weights = null;
      else if (opts.quotaWeights !== undefined) {
        try {
          const parsed = readPrivacyArg(opts.quotaWeights, 'quota-weights');
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).length === 0) {
            throw new Error('give an object with at least one of input, output, cacheRead, cacheWrite (or use --clear-quota-weights)');
          }
          weights = parsed as QuotaWeights;
        } catch (err) {
          console.error(chalk.red(`--quota-weights: ${(err as Error).message}`));
          process.exit(1);
          return;
        }
      }
      let provider: ProviderQuotaReadConfig | undefined;
      try {
        provider = readProviderFlags(opts);
      } catch (err) {
        console.error(chalk.red((err as Error).message));
        process.exit(1);
        return;
      }
      if (provider && (opts.quota !== undefined || opts.clearQuota)) {
        console.error(chalk.red('--quota/--clear-quota cannot be used with --quota-provider or --quota-provider-interval.'));
        process.exit(1);
        return;
      }
      if (opts.quotaBased !== undefined && opts.clearQuotaBased) {
        console.error(chalk.red('--quota-based and --clear-quota-based are mutually exclusive.'));
        process.exit(1);
        return;
      }
      if (opts.clearQuotaBased) body['quotaBased'] = null;
      else if (opts.quotaBased !== undefined) body['quotaBased'] = opts.quotaBased;
      if (opts.clearQuotaCost && (opts.quotaCostInput !== undefined || opts.quotaCostOutput !== undefined)) {
        console.error(chalk.red('--clear-quota-cost cannot be used with --quota-cost-input or --quota-cost-output.'));
        process.exit(1);
        return;
      }
      if (opts.clearQuotaCost) body['quotaCost'] = null;
      else {
        try {
          const quotaCost = readQuotaCost(opts);
          if (quotaCost) body['quotaCost'] = quotaCost;
        } catch (err) {
          console.error(chalk.red((err as Error).message));
          process.exit(1);
          return;
        }
      }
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

      if (Object.keys(body).length === 0 && weights === undefined && !provider) {
        console.error(chalk.red('nothing to update; pass at least one field'));
        process.exit(1);
        return;
      }

      try {
        const { id } = await resolveConnection(idOrLabel);
        if (weights !== undefined || provider) {
          const stored = (await api<ProviderConnection[]>('GET', '/api/connections')).find(c => c.id === id);
          if (!stored) throw new Error(connectionNotFound(idOrLabel));
          const quota: ConnectionQuota = { ...stored.quota };
          if (weights === null) delete quota.weights;
          else if (weights) quota.weights = weights;
          if (provider) quota.provider = { ...quota.provider, ...provider };
          body['quota'] = Object.keys(quota).length > 0 ? quota : null;
        }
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
          printFields(err);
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
          { [chalk.cyan('Endpoint')]: endpointOf(safe) },
          { [chalk.cyan('Enabled')]: safe.enabled ? chalk.green('yes') : chalk.gray('no') },
          { [chalk.cyan('Catalog sync')]: catalogSyncLabel(safe as ProviderConnection) },
        );
        console.log(table.toString());
        console.log(chalk.bold('\nPrivacy:'));
        printPrivacy(safe.privacy);
        console.log(chalk.bold('\nQuota sources:'));
        printQuota((safe as ProviderConnection).quota);
        console.log(`  Quota-based: ${quotaBasedLabel(safe as ProviderConnection)}`);
        console.log(`  Equivalent price (cheapest, decision): ${quotaCostLabel(safe as ProviderConnection)}`);
        // A failed read of the weights must not hide the rest of the connection.
        let quota: { weights?: EffectiveQuotaWeights[] } | undefined;
        try {
          quota = await api<{ weights?: EffectiveQuotaWeights[] } | undefined>('GET', `/api/connections/${encodeURIComponent(safe.id)}/quota`);
        } catch (err) {
          console.log(chalk.gray(`  Quota weights: n/a (${(err as Error).message})`));
          return;
        }
        printQuotaWeights(quota?.weights ?? [], isQuotaModel(safe as ProviderConnection));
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
        printLoadedHint(conn.label ?? idOrLabel, sync);
      } catch (err) {
        if (err instanceof ApiError && err.status === 400 && (err.code ?? err.message) === 'catalog_sync_disabled') {
          console.error(chalk.red(`Catalog sync is off for "${idOrLabel}". Turn it on with: routerly connections edit ${idOrLabel} --catalog-sync`));
        } else if (err instanceof ApiError) {
          console.error(chalk.red(`API error ${err.status}: ${err.message}`));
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

  // ── connections quota ──
  // `fail` is shadowed above by the login one, which drops the status: quota answers keep it (403, 409).
  const quotaFail = (err: unknown): never => {
    if (err instanceof ApiError) console.error(chalk.red(`API error ${err.status}: ${err.message}`));
    else console.error(chalk.red(`Error: ${(err as Error).message}`));
    process.exit(1);
  };

  const quotaCmd = cmd.command('quota <idOrLabel>')
    .description('Show the real-quota windows of a connection with their source (provider, header, declared, measured) and whether it is stale')
    .option('--json', 'Output as JSON')
    .option('--router <id|name>', "Add what this router's quota-throttle policy applies to each window (also needs router:read)")
    .addHelpText('after', `
Examples:
  routerly connections quota c1
  routerly connections quota c1 --json
  routerly connections quota c1 --router production    # cap, sustainable pace and share of requests let through
  routerly connections quota refresh c1    # read the provider quota now (a connection labelled "refresh" is given by id)
Sources are tried in order: provider, header, declared, measured. A value past its validity is skipped (stale).
Between a provider read and a header reading that are both valid, the most recent one answers.
With --router, a window the router's quota-throttle considers shows its cap, the pace that reaches the cap at the
reset (only while the policy judges by pace) and, when it holds requests back, the share let through. Reading it
changes nothing in the policy.
A "balance" window is the money left on a prepaid account; its limit may be derived (highest balance since the last top-up).
To stop a model under a minimum balance, give it a cost limit with providerWindow "balance" (value = USD to keep):
  routerly model edit <id> --limits-json '[{"metric":"cost","windowType":"period","period":"monthly","value":5,"providerWindow":"balance"}]'
Reset times are in local time. A connection paused by a provider limit shows the end of the pause and the command to resume it.
`)
    .action(async (idOrLabel: string, opts: { json?: boolean; router?: string }) => {
      try {
        const conn = await resolveConnection(idOrLabel);
        const query = opts.router === undefined ? '' : `?${await routerQuery(opts.router)}`;
        const res = await api<QuotaRead & { pause?: ConnectionPause | null; alertAt?: number[] }>('GET', `/api/connections/${encodeURIComponent(conn.id)}/quota${query}`);
        if (opts.json) {
          console.log(JSON.stringify(res, null, 2));
          return;
        }
        console.log(alertsLine(res.alertAt));
        if (res.pause) {
          console.log(chalk.yellow(pauseLine(res.pause)));
          console.log(`Resume now: routerly resilience reset --level connection --id ${conn.id} --include-models (requires resilience:manage)`);
        } else if (res.pause === undefined) {
          console.log(chalk.gray('Pause state unknown (the resilience module is off).'));
        }
        printWindows(res, conn.label ?? idOrLabel);
      } catch (err) {
        quotaFail(err);
      }
    });

  quotaCmd.command('refresh <idOrLabel>')
    .description("Read the provider's own quota now, at most once every 30 seconds (requires connections:manage)")
    .option('--json', 'Output as JSON')
    .action(async (idOrLabel: string, _opts: unknown, command: Command) => {
      try {
        const conn = await resolveConnection(idOrLabel);
        const res = await api<QuotaRead & { read: boolean }>('POST', `/api/connections/${encodeURIComponent(conn.id)}/quota/refresh`);
        // The parent command has its own --json, which takes the flag.
        if (command.optsWithGlobals<{ json?: boolean }>().json) {
          console.log(JSON.stringify(res, null, 2));
          return;
        }
        console.log(res.read ? 'Read now.' : 'Not read: the last attempt is too recent (30 s, or the provider rate limit).');
        printWindows(res, conn.label ?? idOrLabel);
      } catch (err) { quotaFail(err); }
    });

  // ── connections catalog ──
  cmd.command('catalog <idOrLabel>')
    .description("List the models you can import into a connection (catalog; for github-copilot, the account), marking those already on it")
    .option('--json', 'Output raw JSON (entries with `present`)')
    .addHelpText('after', `
For github-copilot and openai-oauth the list is read from the account's subscription (an expired login asks to reconnect).
A provider without a catalog (custom, azure-openai, deepinfra, zerogpu...) answers with an error: add its models by hand with:
  routerly model add --id <name>/<model> --provider <provider> --connection <connection> --input-price <usd> --output-price <usd>
  (<provider> is the connection's provider, e.g. deepinfra; use custom only for a custom connection.
   or --price-untracked when the upstream publishes no price; 0 means free)
Import catalog models with: routerly connections import <connection> <model...>
`)
    .action(async (idOrLabel: string, opts: { json?: boolean }) => {
      try {
        const conn = await resolveConnection(idOrLabel);
        const entries = await catalogOf(conn.id);
        if (opts.json) { console.log(JSON.stringify(entries, null, 2)); return; }
        const table = new Table({ head: ['Model', 'Type', 'Context', 'Input /1K', 'Output /1K', 'On connection'].map(h => chalk.cyan(h)) });
        for (const e of entries) {
          table.push([e.id, e.kind ?? chalk.gray('—'), e.contextWindow ? `${Math.round(e.contextWindow / 1000)}k` : '—', e.billing === 'subscription' ? priceCell(e, undefined) : e.pricing ? String(e.pricing.inputPer1kTokens) : chalk.gray('-- not published'), e.billing === 'subscription' ? priceCell(e, undefined) : e.pricing ? String(e.pricing.outputPer1kTokens) : chalk.gray('-- not published'), e.present ? chalk.green('yes') : 'no']);
        }
        console.log(table.toString());
        console.log(chalk.gray(`\n${entries.length} models, ${entries.filter(e => e.present).length} already on "${conn.label ?? idOrLabel}".`));
      } catch (err) { fail(err); }
    });

  // ── connections import ──
  cmd.command('import <idOrLabel> [models...]')
    .description('Import catalog models into a connection, several at once (list them with: routerly connections catalog <connection>)')
    .option('--all', 'Import every catalog model the connection does not have yet')
    .option('--no-enable', 'Create the models disabled (default: enabled)')
    .addOption(new Option('--kind <kind>', 'Kind of every imported model: chat, embedding or decision (default: from the catalog and the id); the catalog sync keeps it').choices([...SELECTABLE_KINDS]))
    .option('--json', 'Output the result as JSON ({ added, skipped })')
    .addHelpText('after', `
Examples:
  routerly connections import openai gpt-4o gpt-4o-mini
  routerly connections import openai text-embedding-3-small --kind embedding
  routerly connections import openai --all --no-enable
  routerly connections import c1 claude-sonnet-4-5 --json
Models already on the connection, unknown to the catalog or whose id is taken are skipped; the others are still imported.
`)
    .action(async (idOrLabel: string, models: string[], opts: { all?: boolean; enable: boolean; kind?: string; json?: boolean }) => {
      let nothing = false;
      try {
        if (!!opts.all === !!models.length) throw new Error(opts.all ? 'Give model ids or --all, not both.' : 'Give at least one model id, or --all.');
        const conn = await resolveConnection(idOrLabel);
        const chosen = opts.all ? (await catalogOf(conn.id)).filter(e => !e.present).map(e => e.id) : models;
        const res = chosen.length === 0 ? { added: [], skipped: [] } : await api<{ added: string[]; skipped: { upstreamModelId: string; reason: string }[] }>(
          'POST', `/api/connections/${encodeURIComponent(conn.id)}/models/import`, { models: chosen, enabled: opts.enable, ...(opts.kind ? { kind: opts.kind } : {}) });
        if (opts.json) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          console.log(chalk.green(`✓ ${res.added.length} model${res.added.length === 1 ? '' : 's'} imported into "${conn.label ?? idOrLabel}"${opts.enable ? '' : ' (disabled)'}.`));
          if (res.added.length) console.log(`  Added:   ${res.added.join(', ')}`);
          if (res.skipped.length) console.log(`  Skipped: ${res.skipped.map(s => `${s.upstreamModelId} (${s.reason})`).join(', ')}`);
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

  // ── connections authorize ──
  cmd.command('authorize')
    .description('Authorize a GitHub Copilot connection through the GitHub device flow')
    .option('--label <label>', 'Label for the new connection (default: generated)')
    .option('--connection <idOrLabel>', 'Re-authorize an existing github-copilot connection instead of creating one')
    .addHelpText('after', `
Examples:
  routerly connections authorize --label "Copilot"
  routerly connections authorize --connection c1
  routerly connections catalog <connection>           # models of the subscription
  routerly connections import <connection> gpt-4.1
`)
    .action(async (opts: { label?: string; connection?: string }) => {
      try {
        // Resolved before the device flow: an unknown connection fails at once.
        const existing = opts.connection ? await resolveConnection(opts.connection) : undefined;
        const d = await api<{ deviceCode: string; userCode: string; verificationUri: string; expiresIn: number; interval: number }>(
          'POST', '/api/connections/github-copilot/device-code');
        console.log(`Open ${chalk.cyan(d.verificationUri)} and enter the code: ${chalk.bold(d.userCode)}`);
        console.log(chalk.gray('Waiting for authorization...'));
        let interval = d.interval;
        const deadline = Date.now() + d.expiresIn * 1000;
        let authorizationId: string | undefined;
        while (!authorizationId) {
          if (Date.now() > deadline) throw new Error('device code expired; run the command again');
          await new Promise(r => setTimeout(r, interval * 1000));
          const r = await api<{ status: string; authorizationId?: string }>(
            'POST', '/api/connections/github-copilot/device-poll', { deviceCode: d.deviceCode });
          if (r.status === 'authorized') authorizationId = r.authorizationId;
          else if (r.status === 'slow_down') interval += 5;
          else if (r.status === 'expired') throw new Error('device code expired; run the command again');
          else if (r.status === 'denied') throw new Error('authorization denied on GitHub');
          else if (r.status === 'no_access') throw new Error('this account has no access to GitHub Copilot');
        }
        const credentials = { authorizationId };
        if (existing) {
          await api<ProviderConnection>('PATCH', `/api/connections/${encodeURIComponent(existing.id)}`, { credentials });
          console.log(chalk.green(`✓ Connection "${opts.connection}" re-authorized.`));
        } else {
          const created = await api<ProviderConnection>('POST', '/api/connections', {
            providerId: 'github-copilot', ...(opts.label ? { label: opts.label } : {}), credentials, enabled: true,
          });
          console.log(chalk.green(`✓ Connection "${created.label}" added (id: ${created.id}).`));
        }
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  return cmd;
}
