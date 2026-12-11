#!/usr/bin/env node
/**
 * Cache bench (ROUT-1076): the same Claude Code task run straight to the provider and through a Routerly test
 * instance, one factor per step, with the cache counters of the Claude Code session log and of Routerly's usage.
 * See docs/contributing/cache-bench.md. Never point it at a production instance.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { CACHE_TTL_ENV, clientEnv, readSession, run, runTurn } from './client.mjs';
import { assertAllowedHost, claudeProcesses, REFUSED_HOSTS } from './guard.mjs';
import { buildLadder, DEFAULT_POLICIES, OFF, selectSteps, TASK } from './ladder.mjs';
import { compare, effectsOf, summarize, summarizeByModel, summarizeRecords, warningsOf, WEIGHTS } from './metrics.mjs';
import { cleanup, createApi, createMockModels, deleteRouter, findModel, usageRecords, waitForUsage } from './routerly.mjs';

export const SCHEMA_VERSION = 1;
const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(HERE, 'fixture-repo');
const SIMULATED = join(HERE, 'simulated-client.mjs');
const MARKER = '.cache-bench';

const HELP = `Usage: node tools/cache-bench/index.mjs --url <url> (--dry-run | --model-a <model> --confirm-quota) [options]

  --url <url>               Routerly TEST instance (required, no default)
  --dry-run                 provider mocks and temporary models instead of a real provider: no quota is used
  --mock-url <url>          dry run: provider mocks already running (default: started here on 127.0.0.1)
  --client <claude|simulated>  dry run: the client (default simulated); a real run always uses claude
  --claude-bin <path>       the claude executable (default: claude)
  --confirm-quota           real run: required, it uses provider quota
  --model-a <model>         real run: the Claude model the client asks for (id, connection/model or upstream name)
  --model-b, --model-c      real run: further Claude models of the two- and three-model steps
  --model-gemma <model>     real run: the non-Claude model of the alternation steps
  --direct-model <name>     real run: model name sent to the provider (default: upstream name of model A)
  --steps <ids>             only these steps (comma separated, prefix* allowed); direct runs are added
  --list                    print the steps and exit
  --reps <n>                repetitions of each step (default 2)
  --effort <low|medium|high>  effort forced by the call-settings step (default low)
  --policies <file.json>    routing policies of the multi-model steps (default: context, health, cheapest, performance)
  --inertia-policy <type>   routing policy type of the inertia steps (skipped without it)
  --gap-short <s>           pause of alternate-within-ttl (default 30)
  --gap-long <s>            pause of alternate-over-ttl (default 330)
  --cache-ttl <5m|1h|client>  cache lifetime asked by every run (default 5m)
  --claude-config-dir <dir> real run: CLAUDE_CONFIG_DIR of the runs (default: <workdir>/claude-config)
  --workdir <dir>           fixed working directory (default: <tmp>/routerly-cache-bench)
  --out <file>              write the JSON result here (default: standard output)
  --table <result.json>     print a Markdown table of a saved result and exit: no run, no quota, no --url
  --table-out <file>        write that table to a file instead of the standard output
  --keep                    keep the routers and models the bench created

Environment: ROUTERLY_BENCH_ADMIN_TOKEN (router:read, router:write, optimizers:read, optimizers:manage,
model:read, settings:read; in a dry run also connections:manage), ROUTERLY_BENCH_USAGE_TOKEN (report:read;
default the former). Direct runs of a real bench use ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN or the login
of --claude-config-dir.`;

export function parseOptions(argv, env = process.env) {
  const text = { type: 'string' };
  const flag = { type: 'boolean' };
  const { values: v } = parseArgs({
    args: argv,
    options: {
      url: text, 'dry-run': flag, 'mock-url': text, client: text, 'claude-bin': text, 'confirm-quota': flag,
      'model-a': text, 'model-b': text, 'model-c': text, 'model-gemma': text, 'direct-model': text,
      steps: text, list: flag, reps: text, effort: text, policies: text, 'inertia-policy': text,
      'gap-short': text, 'gap-long': text, 'cache-ttl': text, 'claude-config-dir': text, workdir: text, out: text, table: text, 'table-out': text,
      keep: flag, help: flag,
    },
  });
  const csv = (s) => (s ? s.split(',').map((x) => x.trim()).filter(Boolean) : []);
  const integer = (name, fallback, min) => {
    const n = v[name] === undefined ? fallback : Number(v[name]);
    if (!Number.isInteger(n) || n < min) throw new Error(`--${name} must be an integer of at least ${min}`);
    return n;
  };
  const dryRun = v['dry-run'] === true;
  const options = {
    help: v.help === true, list: v.list === true, table: v.table, tableOut: v['table-out'],
    url: v.url?.replace(/\/+$/, ''), dryRun, mockUrl: v['mock-url']?.replace(/\/+$/, ''),
    client: v.client ?? (dryRun ? 'simulated' : 'claude'), claudeBin: v['claude-bin'] ?? 'claude',
    confirmQuota: v['confirm-quota'] === true,
    models: { a: v['model-a'], b: v['model-b'], c: v['model-c'], gemma: v['model-gemma'] }, directModel: v['direct-model'],
    steps: csv(v.steps), reps: integer('reps', 2, 1), effort: v.effort ?? 'low', policiesFile: v.policies,
    inertiaPolicy: v['inertia-policy'], gapShort: integer('gap-short', 30, 0), gapLong: integer('gap-long', 330, 0),
    cacheTtl: v['cache-ttl'] ?? '5m', claudeConfigDir: v['claude-config-dir'],
    workdir: resolve(v.workdir ?? join(tmpdir(), 'routerly-cache-bench')), out: v.out, keep: v.keep === true,
    adminToken: env.ROUTERLY_BENCH_ADMIN_TOKEN, usageToken: env.ROUTERLY_BENCH_USAGE_TOKEN || env.ROUTERLY_BENCH_ADMIN_TOKEN,
    refusedHosts: [...REFUSED_HOSTS, ...csv(env.ROUTERLY_BENCH_REFUSED_HOSTS)],
  };
  if (!['low', 'medium', 'high'].includes(options.effort)) throw new Error('--effort must be low, medium or high');
  if (!Object.hasOwn(CACHE_TTL_ENV, options.cacheTtl)) throw new Error('--cache-ttl must be 5m, 1h or client');
  if (!['claude', 'simulated'].includes(options.client)) throw new Error('--client must be claude or simulated');
  if (options.tableOut && !options.table) throw new Error('--table-out needs --table <result.json>');
  if (options.help || options.list || options.table) return options;
  if (!options.url) throw new Error('--url <url> is required: the address of a Routerly test instance');
  if (!options.adminToken) throw new Error('set ROUTERLY_BENCH_ADMIN_TOKEN to an API token of the test instance');
  const given = Object.values(options.models).some(Boolean);
  if (dryRun && (given || options.directModel || options.claudeConfigDir)) throw new Error('--dry-run creates its own models and config directory: drop --model-*, --direct-model and --claude-config-dir');
  if (!dryRun) {
    if (options.client !== 'claude') throw new Error('a real run uses claude: the simulated client only works with --dry-run');
    if (!options.models.a) throw new Error('a real run needs --model-a (or use --dry-run)');
    if (!options.confirmQuota) throw new Error('a real run uses provider quota: confirm it with --confirm-quota (or use --dry-run)');
  }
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

/** The settings a step asked for, as the instance states them. Throws when one did not stick. */
function readBack(stored, requested) {
  const out = {};
  for (const [key, want] of Object.entries(requested)) {
    // An instance that does not state a switch has another default for it: its numbers would carry the wrong label.
    if (key.startsWith('inhibit') && !(key in stored)) throw new Error(`the instance does not state ${key}: it is older than this bench`);
    const got = stored[key] ?? null;
    const list = key === 'policies' || key === 'models';
    const missing = list ? (got ?? []).length !== want.length
      : want === null || want === false ? Boolean(got)
      : want === true ? got !== true
      : got === null;
    if (missing) throw new Error(`the instance did not apply ${key}: asked ${JSON.stringify(want)}, it reads ${JSON.stringify(got)}`);
    out[key] = got;
  }
  return out;
}

async function createRouter(ctx, id, overrides, models) {
  const rows = models.map((modelId) => ({ modelId }));
  const router = await ctx.api('POST', '/api/routers', { name: `cache-bench-${ctx.runId}-${id}`, models: rows });
  ctx.created.routers.push(router.id);
  const settings = { ...OFF, ...overrides, models: rows };
  // PUT, not POST: some settings (keepModelInToolLoop) are only taken by the update.
  await ctx.api('PUT', `/api/routers/${router.id}`, settings);
  const config = readBack(await ctx.api('GET', `/api/routers/${router.id}`), settings);
  return { id: router.id, token: router.token, config };
}

async function pause(ctx, seconds) {
  if (ctx.options.dryRun) {
    // The mock's cache clock moves instead of the wall clock.
    await fetch(`${ctx.mockUrl}/__mock/clock`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ advanceMs: seconds * 1000 }) });
  } else {
    ctx.log(`  pause ${seconds}s`);
    await new Promise((r) => setTimeout(r, seconds * 1000));
  }
}

/** The mock's view of the requests it served, from position `since`; null outside a dry run (unknown). */
async function mockCache(ctx, since = 0) {
  if (!ctx.options.dryRun) return null;
  const res = await fetch(`${ctx.mockUrl}/__mock/cache?since=${since}`);
  if (!res.ok) throw new Error(`provider mocks at ${ctx.mockUrl} answer ${res.status} to /__mock/cache`);
  return res.json();
}

/** Where a direct run goes: the mock in a dry run, otherwise the client's own provider and login. */
const directTarget = (ctx) => (ctx.options.dryRun ? { baseUrl: ctx.mockUrl, token: 'mock-cache-ok' } : undefined);

/** Runs the turns of one session and returns its messages. */
async function runSession(ctx, plan, target, beforeTurn) {
  const sessionId = randomUUID();
  // Of fixed length, in the first message: no session reads the conversation another one left in the cache.
  const nonce = randomUUID();
  const messages = [];
  await freshRepo(ctx.options.workdir);
  const env = clientEnv(ctx.configDir, target, process.env, ctx.options.cacheTtl, ctx.home);
  for (const [turn, prompt] of plan.prompts.entries()) {
    if (plan.gap && turn === 2) await pause(ctx, plan.gap === 'long' ? ctx.options.gapLong : ctx.options.gapShort);
    await beforeTurn?.(turn);
    await runTurn(ctx.bin, { prompt: turn === 0 ? `${prompt}\n\n(run ${nonce})` : prompt, model: ctx.requestModel, sessionId, resume: turn > 0 }, { env, cwd: join(ctx.options.workdir, 'repo') });
    const all = await readSession(ctx.configDir, sessionId);
    if (all.length <= messages.length) throw new Error(`no new message in the session log of ${sessionId} under ${ctx.configDir}`);
    for (const m of all.slice(messages.length)) messages.push({ index: messages.length + 1, turn: turn + 1, ...m });
  }
  return messages;
}

/**
 * One router configured, read back and its usage read, before any session: a token or an instance that cannot do
 * the job stops the bench while no quota has been used.
 */
async function preflight(ctx, steps) {
  if (!steps.some((s) => s.arm === 'routerly')) return;
  const router = await createRouter(ctx, 'preflight', {}, [ctx.claude[0]]);
  await usageRecords(ctx.usageApi, router.id, new Date().toISOString());
  await deleteRouter(ctx.api, ctx.created, router.id);
}

/** One discarded session, so that what it writes to the cache is not charged to whoever comes first. */
async function warmUp(ctx, label, make) {
  ctx.log(`warm-up ${label} (not counted)`);
  let router;
  try {
    router = await make?.();
    await runSession(ctx, { prompts: [TASK] }, router ? { baseUrl: ctx.options.url, token: router.token } : directTarget(ctx));
  } catch (e) {
    const message = `warm-up ${label} failed: ${ctx.redact(e.message)}`;
    ctx.log(`  ${message}`);
    ctx.warnings.push({ code: 'warmUpFailed', message });
  } finally {
    if (router && !ctx.options.keep) await deleteRouter(ctx.api, ctx.created, router.id);
  }
}

/**
 * What every session shares (the tools, and what the client derives from the task) is cached per model and per
 * provider account. It is written before the ladder: direct, then through a router of each Claude model with
 * every setting off.
 */
async function warmUpLadder(ctx, steps) {
  await warmUp(ctx, 'direct');
  const needed = Math.max(0, ...steps.filter((s) => s.arm === 'routerly' && s.needs <= ctx.claude.length).map((s) => s.needs));
  for (const [i, modelId] of ctx.claude.slice(0, needed).entries()) {
    await warmUp(ctx, `through Routerly, model ${'ABC'[i]}`, () => createRouter(ctx, `warm-up-${i + 1}`, {}, [modelId]));
  }
}

/**
 * A step that changes what is sent has its own prefix, which the warm-up of the ladder did not write; a step with
 * pauses may start after the lifetime of that warm-up. Both get one of their own, through a router of their own
 * so that its usage is not counted with the step.
 */
async function warmUpStep(ctx, plan, claude) {
  if (!(plan.optimizer || plan.compactor || plan.callSettings || plan.gap)) return;
  await warmUp(ctx, plan.id, plan.arm === 'routerly' ? () => createRouter(ctx, `warm-up-${plan.id}`, plan.settings, claude) : undefined);
}

/** Why a step cannot run on this instance with these options, or undefined. */
function skipReason(ctx, plan) {
  if (plan.inertia && !ctx.options.inertiaPolicy) return 'no inertia policy named: pass --inertia-policy <type> when the instance has one';
  if (plan.needs > ctx.claude.length) return `needs ${plan.needs} Claude models, ${ctx.claude.length} given (--model-b, --model-c)`;
  if (plan.gemma && !ctx.gemma) return 'needs a non-Claude model (--model-gemma)';
  if (plan.optimizer === 'llmlingua-2' && !ctx.llmlinguaReady) return 'optimizer llmlingua-2 has no usable runtime and model on this instance';
  return undefined;
}

async function runRepetition(ctx, plan, rep, router, claude) {
  const beforeTurn = plan.perTurn && (async (turn) => {
    const modelId = plan.perTurn[turn] === 'gemma' ? ctx.gemma : claude[0];
    await ctx.api('PUT', `/api/routers/${router.id}`, { models: [{ modelId }] });
  });
  const since = (await mockCache(ctx))?.count;
  const from = new Date(Date.now() - 1000).toISOString();
  const target = router ? { baseUrl: ctx.options.url, token: router.token } : directTarget(ctx);
  const messages = await runSession(ctx, plan, target, beforeTurn);
  let records = [];
  if (router) {
    const seen = ctx.seenRecords;
    records = (await waitForUsage(ctx.usageApi, router.id, from, (all) => all.filter((r) => !seen.has(r.id)), messages.length)).filter((r) => !seen.has(r.id));
    for (const r of records) seen.add(r.id);
    if (!records.length) throw new Error('Routerly shows no usage for this router: check that the usage token may read it (report:read)');
  }
  const { calls, totals, perMessage, equivalentCost } = summarize(messages);
  return {
    records,
    result: {
      rep, calls, messages, totals, perMessage, equivalentCost,
      routerlyUsage: router ? summarizeRecords(records, ctx.modelName) : null,
      prefixViolations: (await mockCache(ctx, since))?.violations ?? null,
    },
  };
}

const EMPTY = { appliedConfig: null, reps: [], calls: null, totals: null, perMessage: null, equivalentCost: null, byModel: null, effects: null, ratioToDirect: null, warnings: [] };

async function runStep(ctx, plan) {
  const base = { id: plan.id, factor: plan.factor, arm: plan.arm, reference: plan.reference };
  const reason = skipReason(ctx, plan);
  if (reason) return { ...base, status: 'skipped', reason, ...EMPTY };

  const step = { ...base, status: 'ok', ...EMPTY, reps: [], warnings: [] };
  const records = [];
  let router;
  try {
    const claude = ctx.claude.slice(0, plan.needs);
    if (plan.arm === 'routerly') {
      router = await createRouter(ctx, plan.id, plan.settings, claude);
      step.appliedConfig = router.config;
    }
    await warmUpStep(ctx, plan, claude);
    for (let rep = 1; rep <= ctx.options.reps; rep++) {
      ctx.log(`  repetition ${rep}/${ctx.options.reps}`);
      // The router of an alternation starts each repetition on Claude again (beforeTurn).
      const done = await runRepetition(ctx, plan, rep, router, claude);
      step.reps.push(done.result);
      records.push(...done.records);
    }
  } catch (e) {
    step.status = 'failed';
    step.reason = ctx.redact(e.message);
  } finally {
    if (router && !ctx.options.keep) await deleteRouter(ctx.api, ctx.created, router.id);
  }
  const messages = step.reps.flatMap((r) => r.messages);
  if (messages.length) Object.assign(step, summarize(messages), { byModel: summarizeByModel(messages) });
  if (records.length) step.effects = effectsOf(records);
  if (step.status === 'ok' && plan.callSettings && !step.effects?.callConfig.some((c) => Object.keys(c.applied).length)) {
    step.status = 'failed';
    step.reason = `no effect: Routerly applied no call setting (${JSON.stringify(step.effects?.callConfig.flatMap((c) => c.skipped) ?? [])})`;
  }
  return step;
}

/** Resolves the models of the run: temporary mock ones in a dry run, the operator's otherwise. */
async function prepareModels(ctx) {
  const { options } = ctx;
  const wanted = options.dryRun ? await createMockModels(ctx.api, ctx.mockUrl, ctx.runId, ctx.created) : options.models;
  const all = await ctx.api('GET', '/api/models');
  const find = (name) => (name ? findModel(all, name) : undefined);
  const a = find(wanted.a);
  // C without B counts as no second model: the steps take the Claude models in order.
  const b = find(wanted.b);
  const claude = [a, b, b ? find(wanted.c) : undefined].filter(Boolean);
  const gemma = find(wanted.gemma);
  ctx.claude = claude.map((m) => m.id);
  ctx.gemma = gemma?.id;
  const upstream = (m) => m.upstreamModelId ?? m.id;
  ctx.requestModel = options.directModel ?? upstream(a);
  ctx.modelNames = { claude: claude.map(upstream), gemma: gemma ? upstream(gemma) : null };
  const names = new Map(all.map((m) => [m.id, upstream(m)]));
  ctx.modelName = (id) => names.get(id) ?? id;
}

async function repositoryCommit() {
  return promisify(execFile)('git', ['-C', HERE, 'rev-parse', 'HEAD']).then((r) => r.stdout.trim(), () => null);
}

export async function runBench(options, log = (line) => process.stderr.write(`${line}\n`), { processes = claudeProcesses } = {}) {
  await assertAllowedHost(options.url, options.refusedHosts);
  if (!options.dryRun) {
    const running = await processes();
    if (running.length) throw new Error(`${running.length} Claude Code processes are running on this machine (pid ${running.join(', ')}): a real run never shares the quota with them`);
  }
  const policies = options.policiesFile ? JSON.parse(await readFile(options.policiesFile, 'utf8')) : DEFAULT_POLICIES;

  const secrets = [options.adminToken, options.usageToken, process.env.ANTHROPIC_API_KEY, process.env.CLAUDE_CODE_OAUTH_TOKEN].filter(Boolean);
  const runId = randomUUID().slice(0, 8);
  // A dry run never touches a stored login: its config directory and home are new and removed afterwards.
  const scratch = options.dryRun ? join(options.workdir, `dry-run-${runId}`) : undefined;
  const ctx = {
    options, log, runId,
    api: createApi(options.url, options.adminToken),
    usageApi: createApi(options.url, options.usageToken),
    created: { routers: [], instances: [], connections: [] },
    configDir: resolve(scratch ? join(scratch, 'claude-config') : options.claudeConfigDir ?? join(options.workdir, 'claude-config')),
    home: scratch ? join(scratch, 'home') : undefined,
    bin: options.client === 'simulated' ? SIMULATED : options.claudeBin,
    seenRecords: new Set(),
    warnings: [],
    redact: (text) => secrets.reduce((t, s) => t.replaceAll(s, '***'), String(text)).replace(/sk-(rt|ant)-[\w-]+/g, 'sk-$1-***'),
  };

  const version = await run(ctx.bin, ['--version'], { env: clientEnv(ctx.configDir, undefined, process.env, 'client', ctx.home), cwd: tmpdir(), timeoutMs: 30_000 });
  if (version.code !== 0) throw new Error(`cannot run the client "${ctx.bin}": ${version.stderr.trim() || version.stdout.trim()}`);

  const results = [];
  let leftovers = [];
  let mocks;
  let ladder;
  let info;
  const interrupted = () => { cleanup(ctx.api, ctx.created).finally(() => process.exit(130)); };
  try {
    info = await ctx.api('GET', '/api/system/info');
    const { publicUrl } = await ctx.api('GET', '/api/settings');
    if (publicUrl) await assertAllowedHost(publicUrl, options.refusedHosts);
    await mkdir(ctx.configDir, { recursive: true });
    if (ctx.home) await mkdir(ctx.home, { recursive: true });
    if (options.dryRun) {
      if (options.mockUrl) ctx.mockUrl = options.mockUrl;
      else {
        const { startMocks } = await import('../provider-mocks/index.mjs');
        mocks = await startMocks();
        ctx.mockUrl = mocks.url;
      }
      await mockCache(ctx);
    }
    process.once('SIGINT', interrupted);
    process.once('SIGTERM', interrupted);

    const optimizers = await ctx.api('GET', '/api/optimizers');
    const llmlingua = optimizers.some((o) => o.id === 'llmlingua-2') ? await ctx.api('GET', '/api/optimizers/llmlingua2/model') : undefined;
    ctx.llmlinguaReady = Boolean(llmlingua?.runtimeUsable && llmlingua.checkpoints?.some((c) => c.isDefault && c.state === 'ready'));
    ladder = selectSteps(buildLadder({ effort: options.effort, policies, optimizers, inertiaPolicy: options.inertiaPolicy }), options.steps);
    await prepareModels(ctx);
    await preflight(ctx, ladder);
    await warmUpLadder(ctx, ladder);
    for (const plan of ladder) {
      log(`${plan.id}: ${plan.factor}`);
      const step = await runStep(ctx, plan);
      log(`  ${step.status}${step.reason ? `: ${step.reason}` : ''}`);
      results.push(step);
    }
  } finally {
    process.removeListener('SIGINT', interrupted);
    process.removeListener('SIGTERM', interrupted);
    if (!options.keep) leftovers = await cleanup(ctx.api, ctx.created);
    if (leftovers.length) log(`could not delete: ${leftovers.join('; ')}`);
    await mocks?.close();
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }

  for (const [i, step] of results.entries()) {
    const reference = results.find((s) => s.id === step.reference);
    if (step.status === 'ok' && reference?.status === 'ok') step.ratioToDirect = compare(step, reference);
    step.warnings = warningsOf(step, ladder[i], reference);
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    run: {
      date: new Date().toISOString(),
      commit: await repositoryCommit(),
      instanceVersion: info?.version ?? null,
      client: { kind: options.client, version: version.stdout.trim() },
      dryRun: options.dryRun,
      requestedModel: ctx.requestModel,
      models: ctx.modelNames,
      repetitions: options.reps,
      gapShortSeconds: options.gapShort,
      gapLongSeconds: options.gapLong,
      cacheTtl: options.cacheTtl,
      weights: WEIGHTS,
      policies,
      inertiaPolicy: options.inertiaPolicy ?? null,
      warnings: ctx.warnings,
    },
    steps: results,
    leftovers,
  };
}

/** The final table, one line per step. */
export function table(result) {
  const cell = (v) => (v === null || v === undefined ? '-' : String(v));
  const rows = [['step', 'status', 'calls', 'context/msg', 'write/msg', 'read/msg', 'cost eq.', 'ratio cost', 'ratio write']];
  for (const s of result.steps) {
    rows.push([s.id, s.status, cell(s.calls), cell(s.perMessage?.contextTokens), cell(s.perMessage?.cacheWriteTokens), cell(s.perMessage?.cacheReadTokens), cell(s.equivalentCost), cell(s.ratioToDirect?.cost), cell(s.ratioToDirect?.cacheWrite)]);
  }
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  return rows.map((r) => r.map((v, i) => v.padEnd(widths[i])).join('  ').trimEnd()).join('\n');
}

/** A saved result as a Markdown table, one row per step; the numbers are those of the JSON, an unknown one is a dash. */
export function tableMarkdown(result) {
  if (result?.schemaVersion !== SCHEMA_VERSION) throw new Error(`not a cache bench result of schema version ${SCHEMA_VERSION}`);
  const cell = (v) => (v === null || v === undefined ? '-' : String(v).replace(/\|/g, '\\|').replace(/\s+/g, ' '));
  const row = (cells) => `| ${cells.join(' | ')} |`;
  const lines = [
    row(['step', 'status', 'calls', 'context/msg', 'write/msg', 'read/msg', 'cost eq.', 'ratio cost', 'ratio write', 'ratio read']),
    row(['---', '---', '---:', '---:', '---:', '---:', '---:', '---:', '---:', '---:']),
  ];
  for (const s of result.steps) {
    const status = s.status === 'ok' ? 'ok' : `${s.status}: ${cell(s.reason)}`;
    lines.push(row([cell(s.id), status, cell(s.calls), cell(s.perMessage?.contextTokens), cell(s.perMessage?.cacheWriteTokens), cell(s.perMessage?.cacheReadTokens), cell(s.equivalentCost), cell(s.ratioToDirect?.cost), cell(s.ratioToDirect?.cacheWrite), cell(s.ratioToDirect?.cacheRead)]));
  }
  const w = result.run.weights ?? WEIGHTS;
  const out = [`Run ${cell(result.run.date)}, commit ${cell(result.run.commit)}, ${result.run.dryRun ? 'dry run' : 'real run'}, cache lifetime ${cell(result.run.cacheTtl)}.`, '',
    ...lines, '', `Cost eq. is in input-token equivalents (input ${w.input}x, cache write ${w.cacheWrite}x, cache read ${w.cacheRead}x, output ${w.output}x).`];
  const warnings = [...(result.run.warnings ?? []).map((x) => ['run', x]), ...result.steps.flatMap((s) => (s.warnings ?? []).map((x) => [s.id, x]))];
  if (warnings.length) out.push('', 'Warnings:', ...warnings.map(([id, x]) => `- ${cell(id)}: ${x.code}: ${cell(x.message)}`));
  if (result.leftovers?.length) out.push('', `Left on the instance: ${result.leftovers.map(cell).join(', ')}`);
  return `${out.join('\n')}\n`;
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseOptions(argv);
  if (options.help) return void process.stdout.write(`${HELP}\n`);
  if (options.table) {
    const md = tableMarkdown(JSON.parse(await readFile(options.table, 'utf8')));
    return void (options.tableOut ? await writeFile(options.tableOut, md) : process.stdout.write(md));
  }
  if (options.list) return void process.stdout.write(buildLadder().map((s) => `${s.id}\t${s.factor}`).join('\n') + '\n');
  const result = await runBench(options);
  const json = `${JSON.stringify(result, null, 2)}\n`;
  process.stderr.write(`\n${table(result)}\n`);
  if (options.out) {
    await writeFile(options.out, json);
    process.stderr.write(`\nresult written to ${resolve(options.out)}\n`);
  } else process.stdout.write(json);
  if (result.steps.some((s) => s.status === 'failed') || result.leftovers.length) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((e) => { process.stderr.write(`cache-bench: ${e.message}\n`); process.exit(1); });
}
