#!/usr/bin/env node
/**
 * Cache bench (ROUT-1076): the same `claude -p` task run straight to the provider and through a Routerly test
 * instance, one factor per rung, with the cache counters of the Claude Code session log and of Routerly's usage.
 * See README.md in this directory. Never point it at a production instance.
 */
import { randomUUID } from 'node:crypto';
import { cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { CACHE_TTL_ENV, clientEnv, readSession, run, runTurn } from './client.mjs';
import { buildLadder, DEFAULT_POLICIES, OFF, selectRungs, TASK } from './ladder.mjs';
import { compare, summarizeRecords, summarizeSession, WEIGHTS } from './metrics.mjs';
import { ApiError, cleanup, createApi, createMockModels, findModel, waitForUsage } from './routerly.mjs';

export const SCHEMA_VERSION = 1;
const FIXTURE = fileURLToPath(new URL('./fixture-repo', import.meta.url));
const MARKER = '.cache-bench';

const HELP = `Usage: node tools/cache-bench/index.mjs --routerly <url> (--dry-run | --models <a,b,c>) [options]

  --routerly <url>          Routerly TEST instance (required, no default)
  --dry-run                 use the provider mocks instead of a real provider: no quota is used
  --mock-url <url>          dry-run: provider mocks already running (default: started here on 127.0.0.1)
  --models <a,b,c>          real run: Claude models of the instance, most expensive first; the first is requested
  --gemma <model>           real run: the non-Claude model of the alternation rungs
  --direct-model <name>     real run: model name sent to the provider (default: upstream name of the first model)
  --rungs <ids>             only these rungs (comma separated, prefix* allowed); references are added
  --list                    print the rungs and exit
  --reps <n>                repetitions of each rung (default 1)
  --effort <low|medium|high>  effort forced by the call-settings rung (default low)
  --policies <file.json>    routing policies of the multi-model rungs (default: health, context, cheapest)
  --gap-seconds <n>         pause of the beyond-lifetime rungs (default 330)
  --cache-ttl <5m|1h|client>  cache lifetime asked by every run (default 5m)
  --claude <path>           client to run (default: claude)
  --claude-config-dir <dir> CLAUDE_CONFIG_DIR of the runs (default: <workdir>/claude-config)
  --workdir <dir>           fixed working directory (default: <tmp>/routerly-cache-bench)
  --out <file>              write the JSON result here (default: standard output)
  --keep                    keep the routers and models the bench created

Environment: ROUTERLY_BENCH_TOKEN (API token: router:read, router:write, optimizers:read, optimizers:manage,
model:read; with --dry-run also connections:manage), ROUTERLY_BENCH_USAGE_TOKEN (report:read; default the former,
which then needs report:read too).
Direct runs of a real bench use ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN or the login of --claude-config-dir.`;

export function parseOptions(argv, env = process.env) {
  const { values: v } = parseArgs({
    args: argv,
    options: {
      routerly: { type: 'string' }, 'dry-run': { type: 'boolean' }, 'mock-url': { type: 'string' }, models: { type: 'string' },
      gemma: { type: 'string' }, 'direct-model': { type: 'string' }, rungs: { type: 'string' }, list: { type: 'boolean' },
      reps: { type: 'string' }, effort: { type: 'string' }, policies: { type: 'string' }, 'gap-seconds': { type: 'string' },
      claude: { type: 'string' }, 'claude-config-dir': { type: 'string' }, workdir: { type: 'string' }, out: { type: 'string' },
      keep: { type: 'boolean' }, help: { type: 'boolean' }, 'cache-ttl': { type: 'string' },
    },
  });
  const csv = (s) => (s ? s.split(',').map((x) => x.trim()).filter(Boolean) : []);
  const integer = (name, value, fallback, min) => {
    const n = value === undefined ? fallback : Number(value);
    if (!Number.isInteger(n) || n < min) throw new Error(`--${name} must be an integer of at least ${min}`);
    return n;
  };
  const options = {
    help: v.help === true, list: v.list === true,
    routerly: v.routerly, dryRun: v['dry-run'] === true, mockUrl: v['mock-url'],
    models: csv(v.models), gemma: v.gemma, directModel: v['direct-model'], rungs: csv(v.rungs),
    reps: integer('reps', v.reps, 1, 1), effort: v.effort ?? 'low', policiesFile: v.policies,
    gapSeconds: integer('gap-seconds', v['gap-seconds'], 330, 0), cacheTtl: v['cache-ttl'] ?? '5m',
    claude: v.claude ?? 'claude', claudeConfigDir: v['claude-config-dir'],
    workdir: resolve(v.workdir ?? join(tmpdir(), 'routerly-cache-bench')), out: v.out, keep: v.keep === true,
    token: env.ROUTERLY_BENCH_TOKEN, usageToken: env.ROUTERLY_BENCH_USAGE_TOKEN || env.ROUTERLY_BENCH_TOKEN,
  };
  if (!['low', 'medium', 'high'].includes(options.effort)) throw new Error('--effort must be low, medium or high');
  if (!Object.hasOwn(CACHE_TTL_ENV, options.cacheTtl)) throw new Error('--cache-ttl must be 5m, 1h or client');
  if (options.help || options.list) return options;
  if (!options.routerly) throw new Error('--routerly <url> is required: the address of a Routerly test instance');
  if (!options.token) throw new Error('set ROUTERLY_BENCH_TOKEN to an API token of the test instance');
  if (options.dryRun && (options.models.length || options.gemma)) throw new Error('--dry-run creates its own models: drop --models and --gemma');
  if (!options.dryRun && !options.models.length) throw new Error('a real run needs --models (or use --dry-run)');
  return options;
}

/** The fixed repository at a fixed path, rebuilt before every run. Only a directory the bench made is replaced. */
async function freshRepo(workdir) {
  const repo = join(workdir, 'repo');
  if (await stat(repo).catch(() => undefined)) {
    if (!(await stat(join(repo, MARKER)).catch(() => undefined))) throw new Error(`${repo} exists and was not created by the cache bench: choose another --workdir`);
    await rm(repo, { recursive: true, force: true });
  }
  await mkdir(repo, { recursive: true });
  await writeFile(join(repo, MARKER), '');
  await cp(FIXTURE, repo, { recursive: true });
  return repo;
}

/** Fields of the router as the instance states them, for the settings a rung asked for. Throws when one did not stick. */
function readBack(stored, requested) {
  const out = {};
  for (const [key, want] of Object.entries(requested)) {
    const got = stored[key] ?? null;
    const missing = want === null || want === false ? Boolean(got) && !(Array.isArray(got) && !got.length)
      : want === true ? got !== true
      : key === 'policies' || key === 'models' ? (got ?? []).length !== want.length
      : got === null;
    if (missing) throw new Error(`the instance did not apply ${key}: asked ${JSON.stringify(want)}, it reads ${JSON.stringify(got)}`);
    out[key] = got;
  }
  return out;
}

async function createRouter(ctx, rung, models) {
  const name = `cache-bench-${rung.id}-${ctx.runId}`;
  const router = await ctx.api('POST', '/api/routers', { name, models: models.map((modelId) => ({ modelId })) });
  ctx.created.routers.push(router.id);
  const settings = { ...OFF, ...rung.settings, models: models.map((modelId) => ({ modelId })) };
  // PUT, not POST: some settings (keepModelInToolLoop) are only taken by the update.
  await ctx.api('PUT', `/api/routers/${router.id}`, settings);
  const config = readBack(await ctx.api('GET', `/api/routers/${router.id}`), settings);
  return { id: router.id, token: router.token, config };
}

async function pause(ctx, seconds) {
  if (ctx.options.dryRun) {
    // The mock's cache clock moves instead of the wall clock.
    await fetch(`${ctx.mockUrl}/__mock/anthropic-cache`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ advanceSeconds: seconds }) });
  } else {
    ctx.log(`  pause ${seconds}s`);
    await new Promise((r) => setTimeout(r, seconds * 1000));
  }
}

/** Runs the turns of one repetition and returns its messages, each tagged with repetition and turn. */
async function runConversation(ctx, rung, rep, target, beforeTurn) {
  const sessionId = randomUUID();
  const nonce = randomUUID();
  const messages = [];
  for (const [turn, prompt] of rung.prompts.entries()) {
    if (rung.gapBeforeTurn === turn) await pause(ctx, ctx.options.gapSeconds);
    await beforeTurn?.(turn);
    const cwd = turn === 0 ? await freshRepo(ctx.options.workdir) : join(ctx.options.workdir, 'repo');
    await runTurn(ctx.options.claude, { prompt, model: ctx.requestModel, sessionId, resume: turn > 0, nonce }, { env: clientEnv(ctx.configDir, target, process.env, ctx.options.cacheTtl), cwd });
    const all = await readSession(ctx.configDir, sessionId);
    if (all.length <= messages.length) throw new Error(`no new message in the session log of ${sessionId} (is ${ctx.configDir} the client's config directory?)`);
    for (const m of all.slice(messages.length)) messages.push({ rep, turn: turn + 1, ...m });
  }
  return messages;
}

/** Why a rung cannot run on this instance with these options, or undefined. */
function skipReason(ctx, rung) {
  if (rung.needs > ctx.claudeModels.length) return `needs ${rung.needs} Claude models, ${ctx.claudeModels.length} given`;
  if (rung.gemma && !ctx.gemma) return 'needs a non-Claude model (--gemma)';
  if (rung.optimizer && !ctx.optimizers.has(rung.optimizer)) return `optimizer ${rung.optimizer} is not installed on this instance`;
  return undefined;
}

/** Where a direct run goes: the mock in a dry run, otherwise the client's own provider and login. */
const directTarget = (ctx) => (ctx.options.dryRun ? { baseUrl: ctx.mockUrl, token: 'mock-cache-ok' } : undefined);

async function runRung(ctx, rung) {
  const base = { id: rung.id, factor: rung.factor, via: rung.via, shape: rung.shape, reference: rung.reference };
  const empty = { config: null, claude: null, routerly: null, ratioToDirect: null };
  const skipped = (reason) => ({ ...base, status: 'skipped', reason, ...empty });
  const reason = skipReason(ctx, rung);
  if (reason) return skipped(reason);

  let router;
  let config = null;
  try {
    const claude = ctx.claudeModels.slice(0, rung.needs);
    if (rung.via === 'routerly') {
      try {
        router = await createRouter(ctx, rung, claude);
      } catch (e) {
        if (rung.policy && e instanceof ApiError && e.status === 400 && e.message.includes(rung.policy)) {
          return skipped(`this instance has no ${rung.policy} policy`);
        }
        throw e;
      }
      config = router.config;
    }
    const target = router ? { baseUrl: ctx.options.routerly, token: router.token } : directTarget(ctx);
    const beforeTurn = rung.perTurn && (async (turn) => {
      const modelId = rung.perTurn[turn] === 'gemma' ? ctx.gemma : claude[0];
      await ctx.api('PUT', `/api/routers/${router.id}`, { models: [{ modelId }] });
    });

    const from = new Date(Date.now() - 1000).toISOString();
    const messages = [];
    for (let rep = 1; rep <= ctx.options.reps; rep++) {
      ctx.log(`  repetition ${rep}/${ctx.options.reps}`);
      messages.push(...await runConversation(ctx, rung, rep, target, beforeTurn));
    }
    let routerly = null;
    if (router) {
      const records = await waitForUsage(ctx.usageApi, router.id, from, messages.length);
      routerly = summarizeRecords(records, ctx.modelName);
      if (!routerly.calls) throw new Error('Routerly shows no usage for this router: check that the usage token may read it (report:read)');
    }
    return { ...base, status: 'ok', config, claude: summarizeSession(messages), routerly, ratioToDirect: null };
  } catch (e) {
    return { ...base, status: 'failed', reason: ctx.redact(e.message), ...empty, config };
  }
}

/**
 * What every run shares (the tools, and what the client derives from the task) is cached per model and per
 * provider account. One discarded run of the task writes it before the ladder: direct, then through a router
 * of each Claude model with every setting off, so no rung pays for it just for coming first.
 */
async function warmUp(ctx, rungs) {
  const once = async (label, target) => {
    ctx.log(`warm-up ${label} (not counted)`);
    await runConversation(ctx, { prompts: [TASK] }, 0, target);
  };
  await once('direct', directTarget(ctx));
  const needed = Math.max(0, ...rungs.filter((r) => r.via === 'routerly' && r.needs <= ctx.claudeModels.length).map((r) => r.needs));
  for (const [i, modelId] of ctx.claudeModels.slice(0, needed).entries()) {
    const router = await createRouter(ctx, { id: `warm-up-${i + 1}`, settings: {} }, [modelId]);
    await once(`through Routerly, model ${i + 1}`, { baseUrl: ctx.options.routerly, token: router.token });
  }
}

/** Resolves the models of the run: temporary mock ones with --dry-run, the operator's otherwise. */
async function prepareModels(ctx) {
  const { options } = ctx;
  let wanted = { models: options.models, gemma: options.gemma };
  if (options.dryRun) wanted = await createMockModels(ctx.api, ctx.mockUrl, ctx.runId, ctx.created);
  const all = await ctx.api('GET', '/api/models');
  const claude = wanted.models.map((m) => findModel(all, m));
  ctx.claudeModels = claude.map((m) => m.id);
  ctx.gemma = wanted.gemma ? findModel(all, wanted.gemma).id : undefined;
  ctx.requestModel = options.directModel ?? claude[0].upstreamModelId ?? claude[0].id;
  const names = new Map(all.map((m) => [m.id, m.upstreamModelId ?? m.name ?? m.id]));
  ctx.modelName = (id) => names.get(id) ?? id;
}

export async function runBench(options, log = (line) => process.stderr.write(`${line}\n`)) {
  const policies = options.policiesFile ? JSON.parse(await readFile(options.policiesFile, 'utf8')) : DEFAULT_POLICIES;
  const rungs = selectRungs(buildLadder({ effort: options.effort, policies }), options.rungs);

  const version = await run(options.claude, ['--version'], { env: clientEnv(options.workdir), cwd: tmpdir(), timeoutMs: 30_000 });
  if (version.code !== 0) throw new Error(`cannot run the client "${options.claude}": ${version.stderr.trim() || version.stdout.trim()}`);

  const secrets = [options.token, options.usageToken, process.env.ANTHROPIC_API_KEY, process.env.CLAUDE_CODE_OAUTH_TOKEN].filter(Boolean);
  const ctx = {
    options, log,
    runId: randomUUID().slice(0, 8),
    api: createApi(options.routerly, options.token),
    usageApi: createApi(options.routerly, options.usageToken),
    created: { routers: [], instances: [], connections: [] },
    configDir: resolve(options.claudeConfigDir ?? join(options.workdir, 'claude-config')),
    redact: (text) => secrets.reduce((t, s) => t.replaceAll(s, '***'), String(text)).replace(/sk-(rt|ant)-[\w-]+/g, 'sk-$1-***'),
  };
  await mkdir(ctx.configDir, { recursive: true });

  let mocks;
  const results = [];
  let leftovers = [];
  const interrupted = () => { cleanup(ctx.api, ctx.created).finally(() => process.exit(130)); };
  try {
    if (options.dryRun) {
      if (options.mockUrl) ctx.mockUrl = options.mockUrl.replace(/\/+$/, '');
      else {
        const { startMocks } = await import('../provider-mocks/index.mjs');
        mocks = await startMocks();
        ctx.mockUrl = mocks.url;
      }
    }
    process.once('SIGINT', interrupted);
    process.once('SIGTERM', interrupted);
    ctx.optimizers = new Set((await ctx.api('GET', '/api/optimizers')).map((o) => o.id));
    await prepareModels(ctx);

    await warmUp(ctx, rungs);
    for (const rung of rungs) {
      log(`${rung.id}: ${rung.factor}`);
      const result = await runRung(ctx, rung);
      if (result.status !== 'ok') log(`  ${result.status}: ${result.reason}`);
      results.push(result);
      // Without its reference nothing can be compared: stop before spending more quota.
      if (result.via === 'direct' && result.status === 'failed') throw new Error(`reference ${result.id} failed: ${result.reason}`);
    }
  } finally {
    process.removeListener('SIGINT', interrupted);
    process.removeListener('SIGTERM', interrupted);
    if (!options.keep) leftovers = await cleanup(ctx.api, ctx.created);
    if (leftovers.length) log(`could not delete: ${leftovers.join('; ')}`);
    await mocks?.close();
  }

  for (const result of results) {
    const reference = results.find((r) => r.id === result.reference);
    if (result.status === 'ok' && reference?.status === 'ok') result.ratioToDirect = compare(result.claude, reference.claude);
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    mode: options.dryRun ? 'dry-run' : 'real',
    client: version.stdout.trim(),
    requestedModel: ctx.requestModel,
    repetitions: options.reps,
    gapSeconds: options.gapSeconds,
    cacheTtl: options.cacheTtl,
    weights: WEIGHTS,
    rungs: results,
    leftovers,
  };
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseOptions(argv);
  if (options.help) return void process.stdout.write(`${HELP}\n`);
  if (options.list) return void process.stdout.write(buildLadder().map((r) => `${r.id}\t${r.factor}`).join('\n') + '\n');
  const result = await runBench(options);
  const text = `${JSON.stringify(result, null, 2)}\n`;
  if (options.out) await writeFile(options.out, text);
  else process.stdout.write(text);
  if (result.rungs.some((r) => r.status === 'failed') || result.leftovers.length) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((e) => { process.stderr.write(`cache-bench: ${e.message}\n`); process.exit(1); });
}
