import Fastify from 'fastify';
import cors from '@fastify/cors';
import staticFiles from '@fastify/static';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import authPlugin from './modules/auth/auth.js';
import { loadSecret } from './modules/auth/jwt.js';
import { loadCredentialKey } from './lib/crypto-cred.js';
import { openaiRoutes } from './modules/api-reverse-proxy/openai.js';
import { anthropicRoutes } from './modules/api-reverse-proxy/anthropic.js';
import { passthroughPlugin } from './modules/api-reverse-proxy/passthrough.js';
import { routerPassthroughRoutes } from './modules/api-reverse-proxy/router-passthrough.js';
import { mcpHttpRoutes } from './modules/mcp/http.js';
import { startStdioServer } from './modules/mcp/stdio.js';
import { migrateMcpWriteScope } from './modules/tokens/migrate-mcp-write-scope.js';
import { MCP_TOOLS } from './core/tokens.js';
import { mcpGatewayHttpRoutes } from './modules/mcp/gateway/http.js';
import { apiRoutes } from './modules/api/api.js';
import { metricsRoutes } from './modules/observability/metrics.js';
import { initConfigDirs, readConfig, updateConfig, effectivePort } from './modules/config/loader.js';
import { migrateSso } from './modules/sso/migrate.js';
import { migrateRefreshTokens } from './modules/auth/migrate-refresh-tokens.js';
import { migrateRolePermissions } from './modules/config/migrate-role-permissions.js';
import { runOnce } from './modules/config/run-once.js';
import { migrateOptimizersEnabled } from './modules/routing/profiles/migrate-optimizers-enabled.js';
import { migrateSecurityEnabled } from './modules/routing/profiles/migrate-security-enabled.js';
import { candidatesNowProcessed } from './modules/routing/profiles/candidate-processing-notice.js';
import { routersNowRefusingUnreadable } from './modules/routing/profiles/forwarded-formats-notice.js';
import { migrateCompactorEnabled } from './modules/config/migrate-compactor-enabled.js';
import { migrateModelKind, MODEL_KIND_MIGRATION_ID } from './modules/config/migrate-model-kind.js';
import { migrateCacheInhibit } from './modules/config/migrate-cache-inhibit.js';
import { migratePublicUrlDefault } from './modules/config/migrate-public-url.js';
import { EXPERIMENT_ATTRIBUTION_MIGRATION_ID, migrateExperimentAttribution } from './modules/experiments/attribution-migration.js';
import { migrateRouterStorage, migrateUsageToNdjson, reenableModules } from './modules/config/migrate.js';
import { secureUsageFile } from './modules/config/usageNdjson.js';
import { enforceStartupGuard } from './modules/config/permission-guard.js';
import { pingTelemetry } from './modules/telemetry/telemetry.js';
import { warnExpiringTokens } from './modules/tokens/tokens.js';
import { startCatalogSync } from './modules/catalog/sync.js';
import { updateChecker } from './modules/update-checker/update-checker.js';
import { protocolError, protocolForUrl } from './lib/protocol-errors.js';
import { bootstrap } from './bootstrap/index.js';
import type { Kernel } from './core/index.js';
import { PASSPHRASE_LOG_REDACT } from './modules/config-transfer/routes.js';

// The modular kernel (0.4.0) is decorated onto the Fastify instance so later
// refactory plans can reach its container/events. Routes still call
// config/loader.ts directly, but apiRoutes (modules/api/api.ts) reads
// fastify.kernel to mount route contributions from API_ROUTES.
declare module 'fastify' {
  interface FastifyInstance {
    kernel: Kernel;
  }
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const { version: pkgVersion } = JSON.parse(readFileSync(join(__dirname, '../package.json'), 'utf-8')) as { version: string };

// `routerly mcp serve` runs the service as a stdio MCP server: stdout is the
// JSON-RPC channel, so nothing else may write to it and no port may be bound
// (the regular service is usually already listening on the same host).
const isMcpStdio = () => process.env['ROUTERLY_MCP_STDIO'] === '1';

export async function buildServer() {
  const settings = await readConfig('settings');

  const fastify = Fastify({
    logger: {
      level: settings.logLevel,
      redact: { paths: PASSPHRASE_LOG_REDACT, censor: '[redacted]' },
      ...(isMcpStdio()
        ? { stream: process.stderr }
        : process.env['NODE_ENV'] !== 'production'
        ? { transport: { target: 'pino-pretty', options: { colorize: true } } }
        : {}),
    },
    disableRequestLogging: true,
    bodyLimit: 256 * 1024 * 1024, // 256 MB — support large files, vision, and 2M-token contexts
  });

  // ─── Modular kernel (0.4.0) ───────────────────────────────────────────────
  // Boots alongside Fastify; registers the config, provider, and catalog modules
  // so modules/config/loader.ts, modules/provider/registry.ts, and
  // modules/catalog/fetcher.ts+sync.ts are reachable via CONFIG_STORE,
  // PROVIDER_REGISTRY, and CATALOG for later plans. loadSecret()/
  // initConfigDirs() already ran in startServer() before buildServer(); none
  // of the three modules does IO at register time, so this is order-safe.
  // Additive only, no existing registration is touched.
  const kernel = await bootstrap();
  fastify.decorate('kernel', kernel);
  fastify.addHook('onClose', async () => {
    await kernel.stop();
  });

  // ─── Plugins ─────────────────────────────────────────────────────────────────
  await fastify.register(cors, { origin: true });
  // Non-browser SDK calls on the proxy lanes (no Origin header) get the provider's
  // headers back unaltered: drop the `Vary: Origin` the CORS plugin would add.
  fastify.addHook('onSend', async (req, reply) => {
    const proxied = (req.method === 'POST' && req.url.startsWith('/v1/')) || req.url.startsWith('/passthrough/');
    if (proxied && !req.headers.origin
        && String(reply.getHeader('vary')).toLowerCase() === 'origin') {
      reply.removeHeader('vary');
    }
  });
  // A DELETE with `Content-Type: application/json` and no body (some clients always send the header) is a DELETE
  // without body: drop the header before parsing, so Fastify does not reject it as an empty JSON body (400 FST_ERR_CTP_EMPTY_JSON_BODY).
  fastify.addHook('onRequest', async (req) => {
    if (req.method === 'DELETE' && req.headers['content-type']?.startsWith('application/json')
        && !req.headers['content-length'] && !req.headers['transfer-encoding']) {
      delete req.headers['content-type'];
    }
  });

  // ─── Dashboard static files (served before auth plugin) ───────────────────
  if (settings.dashboardEnabled) {
    const dashboardDist = join(__dirname, '../../dashboard/dist');
    try {
      // Encapsulated plugin: static files + SPA fallback scoped to /dashboard
      await fastify.register(async function dashboardPlugin(scope) {
        await scope.register(staticFiles, {
          root: dashboardDist,
          prefix: '/',
        });
        // SPA fallback: any /dashboard/* path that isn't a static file serves index.html
        scope.setNotFoundHandler(async (_req, reply) => {
          return reply.sendFile('index.html', dashboardDist);
        });
      }, { prefix: '/dashboard' });

      // Redirect /dashboard → /dashboard/
      fastify.get('/dashboard', async (_req, reply) => {
        return reply.redirect('/dashboard/');
      });
    } catch {
      fastify.log.warn('Dashboard dist not found — run `npm run build` in packages/dashboard first');
    }
  }

  // ─── Dashboard REST API (auth handled inside the plugin) ─────────────────
  await fastify.register(apiRoutes);

  // /v1/* errors that never reach a route (malformed JSON, oversized body, ...) get the
  // provider-shaped body instead of Fastify's default; everything else keeps default handling.
  fastify.setErrorHandler(async (err, req, reply) => {
    const status = (err as { statusCode?: number }).statusCode;
    if (!req.url.startsWith('/v1/') || !status || status < 400 || status >= 500) throw err;
    return reply.status(status).send(protocolError(protocolForUrl(req.url), status, (err as Error).message));
  });

  // ─── LLM Proxy auth (only for /v1/* routes) ───────────────────────────────
  await fastify.register(authPlugin);

  // ─── Catch-all: unmatched paths are forwarded to the router's provider ───
  // Raw bytes in so non-JSON bodies (files, audio) reach the upstream verbatim.
  // Encapsulated plugins (passthrough routers, dashboard) keep their own parsers/404 handlers.
  fastify.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
  await fastify.register(passthroughPlugin);

  // ─── LLM Proxy routes ────────────────────────────────────────────────────
  await fastify.register(openaiRoutes);
  await fastify.register(anthropicRoutes);

  // ─── Passthrough routers (RTR-03, self-authenticating — in auth skip list) ──
  await fastify.register(routerPassthroughRoutes);

  // ─── MCP Streamable HTTP endpoint (self-authenticating, in auth skip list) ──
  await fastify.register(mcpHttpRoutes);
  await fastify.register(mcpGatewayHttpRoutes);

  // ─── Root redirect ────────────────────────────────────────────────────────
  fastify.get('/', async (_req, reply) => {
    return reply.redirect('/dashboard/');
  });

  // ─── Prometheus metrics (#93, public — in auth skip list) ─────────────────
  await fastify.register(metricsRoutes);

  // ─── Health check ─────────────────────────────────────────────────────────
  fastify.get('/health', async () => ({
    status: 'ok',
    version: pkgVersion,
    timestamp: new Date().toISOString(),
  }));

  return fastify;
}

export async function startServer() {
  if (isMcpStdio()) console.log = console.error;
  await initConfigDirs();
  await secureUsageFile();

  // Permission guard runs first, before anything else reads or writes a
  // config file (including both migrations below) — an unsafe secrets file
  // must block startup before its content is ever touched.
  await enforceStartupGuard();

  // Runs here, before anything else touches CONFIG_PATHS.routers, and
  // deliberately NOT inside configModule.migrate() (which the kernel wraps in
  // a best-effort try/catch that logs and continues for every other
  // migration). On malformed projects.json this throws (EC3) and that throw
  // must propagate out of startServer() to stop the boot — a service that
  // silently starts with an empty routers.json also permanently defeats this
  // migration's own idempotency check ("routers.json already exists = already
  // migrated") on every future restart, even once the operator fixes the
  // file. See validator report .claude/specs/0.4.1/03-validation/RTR-01.md,
  // iteration 2, finding B2.
  const storageMigrated = await migrateRouterStorage();
  if (storageMigrated !== undefined) {
     
    console.log(`[startup] migrated ${storageMigrated} router(s) from projects.json to routers.json`);
  }

  // Same reasoning and same placement as migrateRouterStorage() above,
  // deliberately NOT inside configModule.migrate() — a corrupted legacy
  // usage.json must fail loudly (EC2) and stop the boot, not start the
  // service on partial/corrupted usage data. See RTR-06 remediation,
  // .claude/specs/0.4.1/03-validation/RTR-06.md, finding B1.
  const migratedUsage = await migrateUsageToNdjson();
  if (migratedUsage > 0) {
     
    console.log(`[startup] migrated ${migratedUsage} usage record(s) from usage.json to usage.ndjson`);
  }

  const reenabled = await reenableModules();
  if (reenabled.length > 0) {
    console.log(`[startup] re-enabled ${reenabled.length} module(s): ${reenabled.join(', ')} (all modules are always active)`);
  }

  const strippedPerms = await migrateRolePermissions();
  if (strippedPerms > 0) {
    console.log(`[startup] removed the obsolete modules:manage permission from ${strippedPerms} role/channel record(s)`);
  }

  await loadSecret();
  await loadCredentialKey();
  const sso = await migrateSso();
  if (sso.provider || sso.users) console.log(`[startup] single sign-on: migrated the old OIDC configuration to the sign-in system "oidc" (${sso.users} account(s))`);
  const sessions = await migrateRefreshTokens();
  if (sessions > 0) console.log(`[startup] sessions: moved ${sessions} refresh token(s) to the list of sessions`);
  const settings = await readConfig('settings');

  if (settings.telemetry?.enabled === true) {
    const { installId, lastPingedVersion } = settings.telemetry;
    const event: 'install' | 'upgrade' | null =
      !lastPingedVersion ? 'install' :
      lastPingedVersion !== pkgVersion ? 'upgrade' :
      null;

    if (event !== null) {
      const ok = await pingTelemetry(installId, event);
      if (ok) {
        // The ping is a network call: record the version on the stored copy, and only while
        // telemetry is still on for the same install.
        await updateConfig('settings', (s) =>
          s.telemetry?.enabled === true && s.telemetry.installId === installId
            ? { ...s, telemetry: { ...s.telemetry, lastPingedVersion: pkgVersion } }
            : s,
        );
      }
    }
  }

  const server = await buildServer();

  // ROUT-923: the optimizers switch. Here and not in a module's migrate(): the kernel logs and
  // continues on a failed module migration, and a failure must stop the boot, never serve with
  // optimizers switched off by mistake. runOnce records only success, so a failed run is retried.
  await runOnce('optimizers-enabled-rout-923', async () => {
    const n = await migrateOptimizersEnabled();
    if (n > 0) console.log(`[startup] optimizers: ${n} router(s) with optimizers running today switched on (routers.json backed up)`);
  });

  // ROUT-924: the security switch, same rules as the optimizers switch above (runOnce, backup, boot stops on failure).
  await runOnce('security-enabled-rout-924', async () => {
    const { changed, inlineOnly } = await migrateSecurityEnabled();
    if (changed > 0) console.log(`[startup] security: ${changed} router(s) with guardrails or PII running today switched on (routers.json backed up)`);
    if (inlineOnly.length > 0) console.log(`[startup] security: router(s) without a security profile, inline guardrails/PII no longer applied on passthrough and orchestrator candidates: ${inlineOnly.join(', ')}`);
  });

  // ROUT-943: candidates of an orchestrator now get guardrails, PII and optimizers. Listed once, at the upgrade; nothing is switched on.
  await runOnce('candidate-processing-rout-927', async () => {
    const names = await candidatesNowProcessed();
    if (names.length > 0) console.log(`[startup] orchestrator candidates: guardrails, PII, optimizers and rewrite now also apply when reached through an orchestrator: ${names.join(', ')}`);
  });

  // RLY-636: forwarded paths are now checked and what cannot be read is refused. Listed once, at the upgrade.
  await runOnce('forwarded-formats-rly-636', async () => {
    const names = await routersNowRefusingUnreadable();
    if (names.length > 0) console.log(`[startup] security: forwarded paths are now checked too, and formats that cannot be read are refused (422 security_unreadable_format), on: ${names.join(', ')}. To forward them unread on a router: routerly router edit "<router>" --forward-unreadable`);
  });

  // ROUT-1149: the allow* router switches became inhibit*, nothing inhibited. Idempotent, so no runOnce.
  const switchRouters = await migrateCacheInhibit();
  if (switchRouters.length > 0) console.log(`[startup] routers: allowCacheRewrites/allowCostlierModels replaced by inhibitCacheRewrites/inhibitCostlierModels, nothing inhibited (routers.json backed up): ${switchRouters.join(', ')}. To inhibit again: routerly router edit "<router>" --inhibit-cache-rewrites --inhibit-costlier-models`);

  // ROUT-926: the compactor flag, same rules as the switches above: a saved block keeps running as enabled.
  await runOnce('compactor-enabled-rout-926', async () => {
    const n = await migrateCompactorEnabled();
    if (n > 0) console.log(`[startup] compactor: ${n} saved router config(s) marked enabled, they keep running (routers.json backed up)`);
  });

  // ROUT-1093: write tools need an explicit token scope; unscoped MCP tokens keep the one they could use.
  await runOnce('mcp-write-scope-rout-1093', async () => {
    const n = await migrateMcpWriteScope();
    if (n > 0) console.log(`[startup] MCP: ${n} token(s) without a scope keep create_router_token; other changes need a token with an explicit scope (users.json backed up)`);
  });

  // ROUT-1121: usage of an experiment token written before the attribution fix gets its variant back, only when it is certain.
  await runOnce(EXPERIMENT_ATTRIBUTION_MIGRATION_ID, async () => {
    const { attributed, left, backup } = await migrateExperimentAttribution();
    if (attributed > 0 || left > 0) console.log(`[startup] experiments: ${attributed} usage record(s) attributed to their variant, ${left} left as they were (variant not unique)${backup ? ` (usage.ndjson backed up: ${backup})` : ''}`);
  });

  // ROUT-1106: saved models whose id reads as embedding and declare no flag become embedding, like new ones.
  await runOnce(MODEL_KIND_MIGRATION_ID, async () => {
    const { changed, usages } = await migrateModelKind();
    if (changed.length > 0) console.log(`[startup] models: ${changed.length} model(s) with an embedding id now marked embedding, no longer chat candidates (instances.json backed up): ${changed.join(', ')}${usages.length ? `; used by: ${[...new Set(usages.map(u => u.name))].join(', ')}` : ''}. To keep one as chat: routerly model edit "<model>" --kind chat`);
  });

  // ROUT-1282: the old seeded publicUrl (http://localhost:3000) is removed so addresses follow the request origin.
  await runOnce('public-url-default-rout-1282', async () => {
    if (await migratePublicUrlDefault()) console.log('[startup] settings: publicUrl http://localhost:3000 (old default) removed, client addresses now follow the address used to reach Routerly (settings.json backed up). To pin one: routerly service configure --public-url <url>');
  });

  // stdio after routes and migrations: tools call the management API of this server in-process.
  if (isMcpStdio()) {
    try {
      await server.ready();
      await startStdioServer(server.kernel.container.resolve(MCP_TOOLS), (options) => server.inject(options));
    } catch (err) {
      // Timers started by modules would keep a dead session alive: exit, with the reason on stderr.
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
    return;
  }

  try {
    await server.listen({ port: effectivePort(settings), host: settings.host });
    const warnTokens = () => void warnExpiringTokens(server.log).catch(() => { /* non-fatal */ });
    warnTokens();
    setInterval(warnTokens, 86_400_000).unref();
    // The 60s integration push is started by the observability module (kernel start).
    // Skipped outside production by default: a dev checkout's package.json version
    // is never bumped by the release job on develop/main (see docs/contributing/
    // releasing.md's "unstamped tag" note), so it always lags the tag a release just
    // cut — comparing it would flag the instance actively building that release as
    // "outdated". ROUTERLY_FORCE_UPDATE_CHECK opts back in for testing the checker itself.
    const updateCheckWanted = process.env['NODE_ENV'] === 'production' || process.env['ROUTERLY_FORCE_UPDATE_CHECK'] === 'true';
    updateChecker.configure(pkgVersion, settings.channel ?? 'latest');
    if (updateCheckWanted && process.env['ROUTERLY_DISABLE_UPDATE_CHECK'] !== 'true') {
      updateChecker.start(pkgVersion, settings.channel ?? 'latest');
    }
    // Apply the provider catalog to registered models at startup and on the cache TTL.
    startCatalogSync(pkgVersion);
  } catch (err) {
    server.log.error(err);
    process.exit(1);
  }
}
