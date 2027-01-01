import { Command, Option } from 'commander';
import chalk from 'chalk';
import Table from 'cli-table3';
import { api, ApiError } from '../api.js';
import { routerWrite, fail } from '../lib/router-write.js';
import { addTokenValueOptions, readTokenValue, errorText, type TokenValueOpts } from '../lib/token-value.js';
import { addRankingDecisionOptions, rankingDecisionBody, type RankingDecisionOpts } from '../lib/ranking-decision.js';
import type { RankingDecisionConfig, UsageAlertsConfig } from '@routerly/shared';
import { servingKind, ROUTING_POLICY_TYPES, DEFAULT_RANKING_ALGORITHM, RANKING_ALGORITHMS, RANKING_DECISION_MIN_CONFIDENCE, DEFAULT_ROUTER_TIMEOUT_MS, isModelRoutable, RECOMMENDED_LOCAL_TIMEOUT_MS, slowProviderTimeoutWarning, isLowTimeoutMs, isLocalSlowModel, PASSTHROUGH_MODEL_ID, CALL_TIERS, CALL_SETTINGS, CALL_MAX_OUTPUT_TOKENS_MIN, CALL_MAX_OUTPUT_TOKENS_MAX, COMPACTOR_POLICY_IDS, COMPACTOR_CATALOG, COMPACTOR_DEFAULT_TARGET_PERCENT, compactorCacheTriggerPercent, REWRITE_INTENSITIES, REWRITE_DEFAULTS } from '@routerly/shared';
import { formatPolicyConfig, formatProfileRef, policyLines, updatePolicyList } from '../lib/policies.js';
import { readCallConfigArg, parseFixedEffort, applyFixedEffort, parseCallPolicies, applyPolicyModes, printCallConfig, callConfigWarningLines, previewCallConfigText, previewCallConfig, CALL_CONFIG_EXPLANATION } from '../lib/call-config.js';
import { readPrivacyArg, formatRequirements, printPrivacyDiagnostics } from '../lib/privacy.js';
import { applyLlmRoutingOptions, llmRoutingLines } from '../lib/llm-routing.js';
import { warnIfFeatureOff } from '../lib/feature-switch.js';
import { INJECTION_OFF_WARNING, applyGuardrailScopes, judgesRequests, ruleIndex, type ScopeOpts } from '../lib/guardrail-scopes.js';
import { printRoutingWarnings } from '../lib/routing-warnings.js';
import type { RewriteConfig, RewriteIntensity, RouterCacheSettings, PrivacyRequirements, RouterPrivacyDiagnostics, CompactorConfig, CompactorMode, CompactorPolicyId, PassthroughException, CallConfig, CallLevel, CallSettings, CallTier, Profile, RouterConfig, RouterEffectiveRouting, RouterProfileRef, RouterKind, RouterModelRef, RoutingPolicy, RoutingPolicyType, TokenModelRef, LimitsMode, Limit, LimitMetric, LimitPeriod, RollingUnit, UserConfig, GuardrailConfig, GuardrailRule, GuardrailRuleType, GuardrailScope, RegexGuardConfig, SemanticGuardConfig, TopicGuardConfig, ModerationGuardConfig, PiiConfig, PiiPolicy } from '@routerly/shared';
import { ask } from '../prompt.js';
import { listUsersOrNone, resolveUserRef, userLabel } from '../lib/user-ref.js';
import { modelsById, modelStatusText } from '../lib/model-status.js';

/**
 * Wire shape of an Orchestrator's candidate as returned by GET /api/routers —
 * `name` is resolved server-side, `limits`/other candidate-Router detail is
 * never included (AC7 opacity). Distinct from the stored `OrchestratorCandidateRef`.
 */
type OrchestratorCandidateWire = { routerId: string; name: string };

// ─── Helper: TTFT timeout display ────────────────────────────────────────────

const LOW_TIMEOUT_ADVICE = `a cold start can fail with "Upstream provider error". Recommended: --timeout ${RECOMMENDED_LOCAL_TIMEOUT_MS} or more.`;

/** Warning for a router that already has a local model and a low timeout (null when none applies). */
function localTimeoutWarning(timeoutMs: number | undefined, models: RouterModelRef[] | undefined): string | null {
  return slowProviderTimeoutWarning(timeoutMs, (models ?? []).map(m => m.modelId))
    ? `Warning: local model with a low timeout; ${LOW_TIMEOUT_ADVICE}`
    : null;
}

/** 0 means "wait as long as the provider takes", which reads better than "0s". */
function formatTimeout(timeoutMs?: number): string {
  if (timeoutMs === 0) return 'off';
  return `${(timeoutMs ?? DEFAULT_ROUTER_TIMEOUT_MS) / 1000}s`;
}

/** Parses --timeout, rejecting anything that is not a non-negative integer. */
function parseTimeoutOption(raw: string): number {
  const ms = Number(raw);
  if (!Number.isInteger(ms) || ms < 0) {
    console.error(chalk.red('--timeout must be a non-negative integer in milliseconds (0 disables the timeout).'));
    process.exit(1);
  }
  return ms;
}

/** The pass-through entry (`__passthrough__`) is rendered distinctly wherever a
 * model list shows model IDs — `model list` and `model reorder`'s confirmation. */
function formatModelId(modelId: string): string {
  return modelId === PASSTHROUGH_MODEL_ID ? `${chalk.gray('(pass-through)')} ${modelId}` : modelId;
}

/** Parses --kind, rejecting anything outside the three valid RouterKind values. */
function parseKindOption(raw: string): RouterKind {
  if (raw !== 'router' && raw !== 'orchestrator' && raw !== 'passthrough') {
    console.error(chalk.red(`--kind must be one of: router, orchestrator, passthrough (got "${raw}").`));
    process.exit(1);
  }
  return raw as RouterKind;
}

/**
 * Parses --candidate <routerId>, rejecting the legacy `<routerId>:<weight>` syntax outright.
 * Order of repetition on the command line is now the priority order (AC9) — there is no
 * weight to parse any more.
 */
function parseCandidateSpec(spec: string): { routerId: string } {
  if (spec.includes(':')) {
    console.error(chalk.red(
      `Invalid --candidate value "${spec}". The <routerId>:<weight> syntax has been removed. ` +
      `Use --candidate <routerId> (repeatable) — the order you repeat --candidate on the command line is now the priority order.`
    ));
    process.exit(1);
  }
  return { routerId: spec };
}

/**
 * Applies `--candidate-limit <routerId>:<metric>:period|rolling:...:<value>` specs onto an
 * already-built candidate list, mirroring `--add-limit`'s token-limit syntax but keyed by
 * candidate router ID instead of model ID.
 */
function applyCandidateLimits(
  candidates: { routerId: string; limits?: Limit[] }[],
  specs: string[]
): void {
  for (const spec of specs) {
    const { id: routerId, limit } = parseLimitSpec(spec, 'router-id');
    const entry = candidates.find(c => c.routerId === routerId);
    if (!entry) {
      console.error(chalk.red(`--candidate-limit references router ID "${routerId}", which is not in --candidate. Add it with --candidate ${routerId} first.`));
      process.exit(1);
    }
    if (!entry.limits) entry.limits = [];
    entry.limits.push(limit);
  }
}

// ─── Helper: resolve router by name or ID ────────────────────────────────────

async function resolveRouter(nameOrId: string): Promise<RouterConfig> {
  const routers = await api<RouterConfig[]>('GET', '/api/routers');
  const router = routers.find(p => p.id === nameOrId || p.name === nameOrId);
  if (!router) {
    console.error(chalk.red(`Router "${nameOrId}" not found. Run \`routerly router list\` to see available routers.`));
    process.exit(1);
  }
  return router;
}

// ─── Helper: resolve user email → id ─────────────────────────────────────────

async function resolveUserId(email: string): Promise<string> {
  const users = await api<UserConfig[]>('GET', '/api/users');
  const user = users.find(u => u.email === email);
  if (!user) {
    console.error(chalk.red(`User "${email}" not found.`));
    process.exit(1);
  }
  return user.id;
}

const EMAILS_NOT_READABLE = '    (emails not readable: user:read missing)';

// ─── Helper: parse limit spec  ────────────────────────────────────────────────
// format: <model-id>:<metric>:<windowType>:<period-or-rolling>:<value>
// examples:
//   openai/gpt-5.2:cost:period:hourly:10
//   openai/gpt-5.2:calls:rolling:1:hour:100   (rolling window: amount + unit)

function parseTags(kvs: string[]): Record<string, string> | undefined {
  if (!kvs.length) return undefined;
  const out: Record<string, string> = {};
  for (const kv of kvs) {
    const eq = kv.indexOf('=');
    if (eq === -1) { out[kv] = ''; } else { out[kv.slice(0, eq)] = kv.slice(eq + 1); }
  }
  return out;
}

function parseLimitSpec(spec: string, idLabel: string = 'model'): { id: string; limit: Limit } {
  const parts = spec.split(':');
  // id (model or router) can contain '/' but we split on ':' — use first segment as the id,
  // rest as limit fields. format: <id>:<metric>:<windowType>:(<period>|<rollingAmount>:<rollingUnit>):<value>
  if (parts.length < 5) {
    console.error(chalk.red(`Invalid limit spec "${spec}". Expected format:\n  <${idLabel}>:<metric>:period:<period>:<value>\n  <${idLabel}>:<metric>:rolling:<amount>:<unit>:<value>`));
    process.exit(1);
  }
  const [id, metric, windowType, ...rest] = parts as [string, string, string, ...string[]];
  let limit: Limit;
  if (windowType === 'period') {
    const [period, value] = rest as [string, string];
    limit = { metric: metric as LimitMetric, windowType: 'period', period: period as LimitPeriod, value: parseFloat(value!) };
  } else if (windowType === 'rolling') {
    const [rollingAmount, rollingUnit, value] = rest as [string, string, string];
    limit = { metric: metric as LimitMetric, windowType: 'rolling', rollingAmount: parseInt(rollingAmount!), rollingUnit: rollingUnit as RollingUnit, value: parseFloat(value!) };
  } else {
    console.error(chalk.red(`Unknown windowType "${windowType}". Use "period" or "rolling".`));
    process.exit(1);
  }
  return { id: id!, limit };
}

// ─── Helper: effective routing (computed by the service, ROUT-685) ───────────

function rankingDecisionText(d: RankingDecisionConfig | undefined): string {
  if (!d) return chalk.yellow('(not set: the default algorithm ranks)');
  return d.model + (d.fallbackModelIds?.length ? chalk.gray(` (reserves: ${d.fallbackModelIds.join(', ')})`) : '')
    + chalk.gray(` · min confidence ${d.minConfidence ?? RANKING_DECISION_MIN_CONFIDENCE}${d.minConfidence === undefined ? ' (default)' : ''}`);
}

/** What the routing really applies: the service's `effectiveRouting`, never recomputed here. */
function effectiveOf(router: RouterConfig): RouterEffectiveRouting {
  return router.effectiveRouting ?? {
    routingProfile: null, optimizerProfile: null, policies: router.policies ?? [],
    policiesSource: 'router', rankingAlgorithm: router.rankingAlgorithm ?? DEFAULT_RANKING_ALGORITHM,
    // Passthrough and orchestrator have no routing profile: the service sends no
    // effectiveRouting for them, the router's own decision model is what ranks.
    ...(router.rankingDecision ? { rankingDecision: router.rankingDecision } : {}),
  };
}

/** Routing / optimizer profile lines, `unresolved` when the router points at a profile that no longer exists. */
function printProfileLines(eff: RouterEffectiveRouting, indent: string): void {
  const line = (label: string, ref: RouterProfileRef | null, unresolved?: string) => {
    if (ref) console.log(chalk.gray(`${indent}${label}`) + formatProfileRef(ref));
    else if (unresolved) console.log(chalk.gray(`${indent}${label}`) + `${unresolved} ` + chalk.yellow('(not found: the default applies)'));
  };
  line('Routing profile:   ', eff.routingProfile, eff.unresolvedProfileId);
  line('Optimizer profile: ', eff.optimizerProfile, eff.unresolvedOptimizerProfileId);
}

interface SecurityPreview {
  pipeline: { kind: 'disabled' | 'profile' | 'custom' | 'none'; profileId?: string; label: string };
  guardrails: { rules: { type: string; target?: string; block?: boolean; enabled?: boolean }[] };
  pii: { policies: { target?: string; mode?: string; enabled?: boolean }[] };
  /** What acts on a request: enabled rules (injection detection counts as one) and enabled PII policies. */
  active: { rules: number; piiPolicies: number };
}

/** What the service resolves for a request on this router (same code as the request pipeline). */
async function printSecurityPipeline(routerId: string): Promise<void> {
  console.log(chalk.bold('\n  Security'));
  let sec: SecurityPreview | undefined;
  try {
    sec = await api<SecurityPreview>('POST', '/api/security/preview', { routerId });
  } catch {
    sec = undefined;
  }
  if (!sec?.pipeline) {
    console.log(chalk.gray('    (not readable)'));
    return;
  }
  const { pipeline } = sec;
  if (pipeline.kind === 'disabled') {
    console.log(chalk.gray(`    Status:     `) + 'disabled (no guardrail or PII runs; change with router edit --security)');
    return;
  }
  console.log(chalk.gray(`    Profile:    `) + (pipeline.kind === 'none'
    ? 'none (no profile)'
    : pipeline.kind === 'profile' ? `${pipeline.label} (${pipeline.profileId})` : 'custom'));
  const tags = (...t: (string | false | undefined)[]) => { const on = t.filter(Boolean); return on.length ? ` (${on.join(', ')})` : ''; };
  const rules = sec.guardrails.rules.map(r => r.type + tags(r.target, r.block === true && 'blocking', r.enabled === false && 'disabled'));
  const pii = sec.pii.policies.map(p => (p.mode === 'reversible' ? 'reversible masking' : 'redaction') + tags(p.mode !== 'reversible' && p.target, p.enabled === false && 'disabled'));
  console.log(chalk.gray(`    Guardrails: `) + (rules.length ? rules.join(', ') : chalk.gray('(none)')));
  console.log(chalk.gray(`    PII:        `) + (pii.length ? pii.join(', ') : chalk.gray('(none)')));
}

function printPolicyTable(policies: RoutingPolicy[]): void {
  const table = new Table({ head: ['#', 'Policy', 'Enabled', 'Config'].map(h => chalk.cyan(h)) });
  policies.forEach((p, i) => {
    table.push([i + 1, p.type, p.enabled ? chalk.green('✓') : chalk.gray('—'), formatPolicyConfig(p.config, p.type, p.enabled)]);
  });
  console.log(table.toString());
}

/** Inline policies are ignored while a routing profile is bound: say so before editing them. */
function warnInlinePolicies(router: RouterConfig): void {
  const eff = effectiveOf(router);
  const profileId = eff.routingProfile?.id ?? eff.unresolvedProfileId ?? router.routingProfileId ?? router.profileId;
  if (!profileId) return;
  const label = eff.routingProfile ? `"${eff.routingProfile.label}" (${profileId})` : profileId;
  console.error(chalk.yellow(`warning: router uses routing profile ${label}; its policies apply, the router's own policies are ignored. Edit the profile instead.`));
}

// ─── Routing subcommand group ─────────────────────────────────────────────────

function makeRoutingCommand(): Command {
  const cmd = new Command('routing').description('Manage router routing configuration');

  // routing show <router>
  cmd.command('show <router>')
    .description('Show routing configuration for a router')
    .option('--json', 'Output the effective ranking algorithm and policies as JSON')
    .addHelpText('after', `
Examples:
  routerly router routing show my-api
  routerly router routing show my-api --json
`)
    .action(async (nameOrId: string, opts: { json?: boolean }) => {
      try {
        const router = await resolveRouter(nameOrId);
        const eff = effectiveOf(router);
        if (opts.json) {
          console.log(JSON.stringify({
            routerId: router.id,
            routingProfileId: router.routingProfileId ?? router.profileId ?? null,
            ...(eff.routingProfile ? { routingProfile: { id: eff.routingProfile.id, label: eff.routingProfile.label, version: eff.routingProfile.version } } : {}),
            rankingAlgorithm: eff.rankingAlgorithm,
            ...(eff.rankingDecision ? { rankingDecision: eff.rankingDecision } : {}),
            rankingSource: eff.policiesSource,
            policies: eff.policies,
            effectiveRouting: eff,
            ...(router.routingWarnings !== undefined ? { routingWarnings: router.routingWarnings } : {}),
          }, null, 2));
          return;
        }
        console.log(chalk.bold(`\nRouting — ${router.name}`));
        console.log(chalk.gray(`  Auto-routing:    `) + (router.autoRouting ? chalk.green('enabled') : chalk.yellow('disabled')));
        for (const line of llmRoutingLines(router, eff)) console.log(line);
        console.log(chalk.gray(`  Ranking algorithm: `) + eff.rankingAlgorithm + chalk.gray(eff.routingProfile ? ` (profile ${eff.routingProfile.label})` : ' (router)'));
        if (eff.rankingAlgorithm === 'decision-model') console.log(chalk.gray(`  Decision model:  `) + rankingDecisionText(eff.rankingDecision));
        printProfileLines(eff, '  ');
        printRoutingWarnings(router.routingWarnings, 'stdout', '  ');
        if (eff.policies.length === 0) {
          console.log(chalk.gray('\n  No routing policies configured.'));
        } else {
          console.log(chalk.gray(`\n  Policies from ${eff.policiesSource === 'profile' ? 'the routing profile (edit them with `routerly profiles`)' : 'the router'}:`));
          printPolicyTable(eff.policies);
        }
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  // routing update <router>
  addRankingDecisionOptions(cmd.command('update <router>'))
    .description('Update routing model, auto-routing and ranking algorithm settings')
    .addHelpText('after', `
Examples:
  # Enable auto-routing with a specific routing model
  routerly router routing update my-api --routing-model ollama/qwen3.5:9b --auto-routing

  # Disable auto-routing
  routerly router routing update my-api --no-auto-routing

  # Set fallback routing models
  routerly router routing update my-api --fallback-models gpt-4o-mini,claude-3-5-haiku

  # Set the ranking algorithm (how policy results become the candidate order)
  routerly router routing update my-api --ranking-algorithm default

  # Let a decision model arbitrate between the policy results (reserves are optional)
  routerly router routing update my-api --ranking-algorithm decision-model --ranking-model jev --ranking-fallback-models jev-backup
`)
    .option('--routing-model <id>', 'Model the llm routing policy asks (the policy\'s own setting when the router has one, else the router default)')
    .option('--fallback-models <ids>', 'Comma-separated reserve routing models, tried in order (empty string clears)')
    .option('--routing-timeout-ms <ms>', 'Time budget of the llm routing policy, 500-120000 (or "none" to clear); needs an llm policy on the router')
    .option('--auto-routing', 'Enable auto-routing')
    .option('--no-auto-routing', 'Disable auto-routing')
    .addOption(new Option('--ranking-algorithm <id>', 'Ranking algorithm: how policy results become the candidate order').choices(RANKING_ALGORITHMS))
    .action(async (nameOrId: string, opts: { routingModel?: string; fallbackModels?: string; routingTimeoutMs?: string; autoRouting?: boolean; rankingAlgorithm?: string } & RankingDecisionOpts) => {
      try {
        const router = await resolveRouter(nameOrId);
        const rankingDecision = rankingDecisionBody(opts, router.rankingDecision);
        const llm = applyLlmRoutingOptions(router, opts);
        for (const line of llm.notes) console.error(chalk.yellow(line));
        const body: Record<string, unknown> = {
          name: router.name,
          models: router.models,
          timeoutMs: router.timeoutMs,
          // Only a changed list goes out (new array): resending an untouched one would be refused on an old entry.
          ...(llm.policies !== router.policies ? { policies: llm.policies } : {}),
          autoRouting: opts.autoRouting !== undefined ? opts.autoRouting : router.autoRouting,
          routingModelId: llm.routingModelId,
          fallbackRoutingModelIds: llm.fallbackRoutingModelIds,
          ...(opts.rankingAlgorithm !== undefined ? { rankingAlgorithm: opts.rankingAlgorithm } : {}),
          ...(rankingDecision !== undefined ? { rankingDecision } : {}),
        };
        if (opts.rankingAlgorithm !== undefined || rankingDecision !== undefined) {
          const profile = effectiveOf(router).routingProfile;
          if (profile) {
            console.error(chalk.yellow(`warning: router uses profile "${profile.label}"; its ranking algorithm applies`));
          }
        }
        const saved = await routerWrite<RouterConfig>('PUT', router, '', body);
        printRoutingWarnings(saved?.routingWarnings, 'stderr');
        console.log(chalk.green(`✓ Routing updated for "${router.name}".`));
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  // ── routing policy subgroup ──────────────────────────────────────────────────
  const policyCmd = new Command('policy').description('Manage routing policies for a router');

  policyCmd.command('list <router>')
    .description('List all routing policies')
    .addHelpText('after', `
Examples:
  routerly router routing policy list my-api
`)
    .action(async (nameOrId: string) => {
      try {
        const router = await resolveRouter(nameOrId);
        const eff = effectiveOf(router);
        printProfileLines(eff, '');
        if (eff.policies.length === 0) {
          console.log(chalk.yellow(eff.routingProfile ? `Routing profile ${eff.routingProfile.label} has no policies.` : 'No routing policies configured.'));
          return;
        }
        printPolicyTable(eff.policies);
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  policyCmd.command('enable <router> <type>')
    .description('Enable a routing policy (adds it if not present)')
    .addHelpText('after', `
window-pacing config (all optional, defaults in brackets): kinds [session,daily,weekly,monthly; rolling only with a length in the key], gain 0.1-10 [1],
  nearReset 0-1 share of the window [0.2], nearResetBoost 1-5 [1.5], minElapsed 0-0.5 share of the window [0.05]. Unknown keys are rejected.
quota-throttle config (all optional, defaults in brackets): dayCap, nightCap, weekendCap, weeklyCap 0-100 percent of the window [100] (the highest use a quota model may reach by day, night, weekend and in weekly or longer windows),
  soft 0-1 [0.8] and hard 0-1 [0.95] (share of the cap where the slowdown starts and where it stops; soft must be below hard), rateControl true|false [true] and rmax 1.1-10 [2] (pace control),
  rateFloor true|false [true], floorMargin 0-50 [3], lookbackSession 0.1-5 hours [0.75], lookbackLong 0.5-72 hours [3], minSpan 0.05-5 hours [0.33], holdUp 0-7200 seconds [600],
  nightStart and nightEnd 0-23 whole hours [22, 8], timezone IANA name [UTC], kinds [session,daily,weekly,monthly]. Unknown keys are rejected. No effect while the router puts quota models last (router edit).
inertia config (defaults in brackets): mode always|savings (required), ttlMinutes 1-60 [5], fullStrengthTokens 1000-1000000 [100000], expectedCalls 1-100 [1]. Unknown keys are rejected.
  mode always: a conversation keeps the model that served it (up to 1 hour), and the policies that ask a model are not called; the model is released on an error, a limit, privacy, resilience, a policy exclusion or demotion, or a model the client names with model-preference.
  mode savings: a candidate whose switch does not repay the cost of rewriting the cached context goes last.

Policy types: ${ROUTING_POLICY_TYPES.join(', ')}
Orchestrator routers only support: health, rate-limit, fairness, performance, budget-remaining — the others pick among a router's own models, which an orchestrator has none of.

Examples:
  routerly router routing policy enable my-api health
  routerly router routing policy enable my-api llm --config '{"memoryCount":3}'
  routerly router routing policy enable my-api decision --config '{"mode":"models","model":"typesafe/jev-latest","fallbackModelIds":["typesafe-backup/jev-latest"],"minConfidence":0.6,"timeoutMs":4000}'
  routerly router routing policy enable my-api decision --config '{"mode":"intents","model":"typesafe/jev-latest","intents":{"customer support":{"examples":["I want a refund"],"candidate_models":["openai/gpt-4o","openai/gpt-4o-mini"]},"development":{"examples":["fix this function"],"candidate_models":["openai/gpt-4o"]}}}'
  routerly router routing policy enable my-api model-preference --config '{"bonus":0.8}'
  routerly router routing policy enable my-api model-preference --config '{"required":true}'
  routerly router routing policy enable my-api quota-first --config '{"onExhausted":"last-resort","baseScore":0.5}'
  routerly router routing policy enable my-api quota-reserve --config '{"reservePercent":20}'   # priority routers: routerly router edit <router> --quota-priority
  routerly router routing policy enable my-api budget-remaining --config '{"nearLimit":0.8,"penalty":0.5}'
  routerly router routing policy enable my-api inertia --config '{"mode":"always"}'
  routerly router routing policy enable my-api inertia --config '{"mode":"savings","expectedCalls":3}'
  routerly router routing policy enable my-api quota-throttle --config '{"dayCap":80,"weeklyCap":90}'
  routerly router routing policy enable my-api window-pacing --config '{"gain":1,"nearReset":0.2,"nearResetBoost":1.5,"kinds":["session","weekly"]}'
  routerly router routing policy enable my-api context --config '{"allowCompaction":true,"feasibilityRatio":2,"compactScore":0.8}'
  routerly router routing policy enable my-api semantic-intent --config '{"embedding_provider":"openai","embedding_model":"text-embedding-3-small","absolute_threshold":0.60,"ambiguity_threshold":0.08,"intents":{"coding":{"examples":["write a python function"],"candidate_models":["qwen-coder"]}}}'
  # the call dialect follows the registered embedding model, e.g. "embedding_model":"ollama/nomic-embed-text" calls Ollama /api/embed
`)
    .option('--config <json>', 'Policy-specific configuration as JSON')
    .action(async (nameOrId: string, type: string, opts: { config?: string }) => {
      try {
        if (!(ROUTING_POLICY_TYPES as readonly string[]).includes(type)) {
          console.error(chalk.red(`Unknown policy type "${type}". Valid: ${ROUTING_POLICY_TYPES.join(', ')}`));
          process.exit(1);
        }
        const router = await resolveRouter(nameOrId);
        warnInlinePolicies(router);
        // Shared body with `profiles policy enable` (ROUT-1216): same JSON parsing,
        // same validators as the API, same messages, exit 1 on an invalid config.
        const policies = updatePolicyList(router.policies ?? [], type, true, opts.config);
        const saved = await routerWrite<RouterConfig>('PUT', router, '', {
          name: router.name, models: router.models, timeoutMs: router.timeoutMs,
          autoRouting: router.autoRouting, routingModelId: router.routingModelId,
          fallbackRoutingModelIds: router.fallbackRoutingModelIds, policies,
        });
        printRoutingWarnings(saved?.routingWarnings, 'stderr');
        console.log(chalk.green(`✓ Policy "${type}" enabled for "${router.name}".`));
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  policyCmd.command('disable <router> <type>')
    .description('Disable a routing policy')
    .addHelpText('after', `
Examples:
  routerly router routing policy disable my-api cheapest
`)
    .action(async (nameOrId: string, type: string) => {
      try {
        const router = await resolveRouter(nameOrId);
        warnInlinePolicies(router);
        // Shared body with `profiles policy disable` (ROUT-1216): keeps the config,
        // returns undefined when the policy is not in the list.
        const policies = updatePolicyList(router.policies ?? [], type, false);
        if (!policies) {
          console.log(chalk.yellow(`Policy "${type}" is not configured for "${router.name}".`));
          return;
        }
        const saved = await routerWrite<RouterConfig>('PUT', router, '', {
          name: router.name, models: router.models, timeoutMs: router.timeoutMs,
          autoRouting: router.autoRouting, routingModelId: router.routingModelId,
          fallbackRoutingModelIds: router.fallbackRoutingModelIds, policies,
        });
        printRoutingWarnings(saved?.routingWarnings, 'stderr');
        console.log(chalk.green(`✓ Policy "${type}" disabled for "${router.name}".`));
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  policyCmd.command('reorder <router> <types>')
    .description('Reorder routing policies (comma-separated list of types in desired order)')
    .addHelpText('after', `
Examples:
  routerly router routing policy reorder my-api health,context,budget-remaining,llm,cheapest
`)
    .action(async (nameOrId: string, typesStr: string) => {
      try {
        const router = await resolveRouter(nameOrId);
        warnInlinePolicies(router);
        const order = typesStr.split(',').map(s => s.trim()).filter(Boolean) as RoutingPolicyType[];
        const existing = router.policies ?? [];
        // Place policies matching the order first, then append any not mentioned
        const reordered: RoutingPolicy[] = [];
        for (const t of order) {
          const found = existing.find(p => p.type === t);
          if (found) reordered.push(found);
        }
        for (const p of existing) {
          if (!reordered.includes(p)) reordered.push(p);
        }
        const saved = await routerWrite<RouterConfig>('PUT', router, '', {
          name: router.name, models: router.models, timeoutMs: router.timeoutMs,
          autoRouting: router.autoRouting, routingModelId: router.routingModelId,
          fallbackRoutingModelIds: router.fallbackRoutingModelIds, policies: reordered,
        });
        printRoutingWarnings(saved?.routingWarnings, 'stderr');
        console.log(chalk.green(`✓ Policies reordered for "${router.name}".`));
        reordered.forEach((p, i) => console.log(chalk.gray(`  ${i + 1}. ${p.type} (${p.enabled ? 'enabled' : 'disabled'})`)));
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  cmd.addCommand(policyCmd);
  return cmd;
}

// ─── passthrough exceptions ──────────────────────────────────────────────────

/** Router PUT needs the identity fields; mirrors `callConfigBody`. */
function exceptionsBody(router: RouterConfig, exceptions: PassthroughException[]): Record<string, unknown> {
  return { name: router.name, models: router.models, exceptions };
}

/** Error of the exception commands: `code` is the machine-readable part printed by `--json`. */
class ExceptionCliError extends Error {
  constructor(public readonly code: string, message: string) { super(message); }
}
const bail = (code: string, message: string): never => { throw new ExceptionCliError(code, message); };

function requirePassthrough(router: RouterConfig): void {
  if (router.kind !== 'passthrough') bail('not_passthrough', `Router "${router.name}" is not a passthrough router: exceptions are only supported on passthrough routers.`);
}

/** A rule by its id, or by an unambiguous id prefix (ids are `exc_` + hex). */
function findRule(rules: PassthroughException[], idOrPrefix: string): number {
  const exact = rules.findIndex(r => r.id === idOrPrefix);
  if (exact !== -1) return exact;
  const hits = rules.flatMap((r, i) => (idOrPrefix && r.id.startsWith(idOrPrefix) ? [i] : []));
  if (hits.length === 1) return hits[0]!;
  return hits.length > 1
    ? bail('ambiguous_id', `Id "${idOrPrefix}" matches ${hits.length} exceptions: use more characters.`)
    : bail('exception_not_found', `No exception with id "${idOrPrefix}". Use \`exception list\` to see the ids${rules.length ? '' : ' (there are no exceptions)'}.`);
}

async function saveExceptions(router: RouterConfig, exceptions: PassthroughException[]): Promise<PassthroughException[]> {
  const saved = await routerWrite<RouterConfig>('PUT', router, '', exceptionsBody(router, exceptions));
  return saved.exceptions ?? [];
}

function makePassthroughCommand(): Command {
  const cmd = new Command('passthrough').description('Passthrough router settings');
  const exc = new Command('exception').description('Send requests for specific models to one of the passthrough router\'s own models (token-authenticated requests only). Rules are checked in order: the first match wins.');

  exc.command('list <router>')
    .description('List the exception rules of a passthrough router in matching order (first match wins)')
    .option('--json', 'Output raw JSON')
    .addHelpText('after', `
Examples:
  routerly router passthrough exception list my-passthrough
  routerly router passthrough exception list my-passthrough --json
`)
    .action(async (nameOrId: string, opts: { json?: boolean }) => {
      try {
        const router = await resolveRouter(nameOrId);
        const exceptions = router.exceptions ?? [];
        if (opts.json) {
          console.log(JSON.stringify(exceptions, null, 2));
          return;
        }
        if (!exceptions.length) {
          console.log(chalk.dim("No exceptions: every request follows the router's model list."));
          return;
        }
        const table = new Table({ head: ['#', 'Id', 'Match', 'Target'].map(h => chalk.cyan(h)) });
        exceptions.forEach((e, i) => table.push([i + 1, e.id, e.match, e.targetModelId]));
        console.log(table.toString());
      } catch (err) { fail(err, opts.json); }
    });

  exc.command('add <router>')
    .description('Add an exception rule at the end (or at --position): requests whose model matches go to a model of this router')
    .requiredOption('--match <pattern>', 'Requested model to match: exact, case-sensitive; * matches any sequence (e.g. gpt-4o, claude-*)')
    .requiredOption('--target <model-id>', "One of the router's own models (see `router model list`)")
    .option('--position <n>', 'Place the rule at this 1-based position (default: last)')
    .option('--json', 'Output the saved exceptions as JSON')
    .addHelpText('after', `
Examples:
  routerly router passthrough exception add my-passthrough --match gpt-4o --target openai/gpt-4o
  routerly router passthrough exception add my-passthrough --match 'claude-*' --target anthropic/claude-sonnet-4-5 --position 1 --json
`)
    .action(async (nameOrId: string, opts: { match: string; target: string; position?: string; json?: boolean }) => {
      try {
        const router = await resolveRouter(nameOrId);
        requirePassthrough(router);
        const match = opts.match.trim();
        if (!match) bail('invalid_match', '--match cannot be empty.');
        if (opts.target === PASSTHROUGH_MODEL_ID || !router.models.some(m => m.modelId === opts.target)) {
          bail('invalid_target', `Target "${opts.target}" is not a model of router "${router.name}". Run \`routerly router model list ${router.name}\`.`);
        }
        const before = router.exceptions ?? [];
        const position = opts.position === undefined ? before.length + 1 : Number(opts.position);
        if (!Number.isInteger(position) || position < 1 || position > before.length + 1) {
          bail('invalid_position', `Invalid --position "${opts.position}": use a number from 1 to ${before.length + 1}.`);
        }
        // The service assigns the id of the new rule (the one without an id in the body).
        const draft = [...before];
        draft.splice(position - 1, 0, { match, targetModelId: opts.target } as PassthroughException);
        const saved = await saveExceptions(router, draft);
        if (opts.json) {
          console.log(JSON.stringify(saved, null, 2));
          return;
        }
        const created = saved[position - 1];
        console.log(chalk.green(`✓ Exception ${created?.id ?? ''} added to "${router.name}" at position ${position}: ${match} → ${opts.target}`));
      } catch (err) { fail(err, opts.json); }
    });

  exc.command('remove <router> <id>')
    .description('Remove an exception rule by its id (see `exception list`)')
    .option('--json', 'Output the remaining exceptions as JSON')
    .addHelpText('after', `
Examples:
  routerly router passthrough exception remove my-passthrough exc_3fa9c2d1e0
`)
    .action(async (nameOrId: string, id: string, opts: { json?: boolean }) => {
      try {
        const router = await resolveRouter(nameOrId);
        const before = router.exceptions ?? [];
        const index = findRule(before, id);
        const saved = await saveExceptions(router, before.filter((_, i) => i !== index));
        if (opts.json) {
          console.log(JSON.stringify(saved, null, 2));
          return;
        }
        console.log(chalk.green(`✓ Exception ${before[index]!.id} removed from "${router.name}".`));
      } catch (err) { fail(err, opts.json); }
    });

  exc.command('move <router> <id>')
    .description('Change the matching order: move a rule to a position or before another rule')
    .option('--to <n>', 'New 1-based position')
    .option('--before <id>', 'Place the rule right before this other rule')
    .option('--json', 'Output the saved exceptions as JSON')
    .addHelpText('after', `
Examples:
  routerly router passthrough exception move my-passthrough exc_3fa9c2d1e0 --to 1
  routerly router passthrough exception move my-passthrough exc_3fa9c2d1e0 --before exc_77b1aa0c42
`)
    .action(async (nameOrId: string, id: string, opts: { to?: string; before?: string; json?: boolean }) => {
      try {
        if ((opts.to === undefined) === (opts.before === undefined)) bail('invalid_arguments', 'Give exactly one of --to <n> or --before <id>.');
        const router = await resolveRouter(nameOrId);
        const rules = router.exceptions ?? [];
        const from = findRule(rules, id);
        const moving = rules[from]!;
        const rest = rules.filter((_, i) => i !== from);
        let to: number;
        if (opts.before !== undefined) {
          const beforeIdx = findRule(rest, opts.before);
          to = beforeIdx;
        } else {
          const n = Number(opts.to);
          if (!Number.isInteger(n) || n < 1 || n > rules.length) bail('invalid_position', `Invalid --to "${opts.to}": use a number from 1 to ${rules.length}.`);
          to = n - 1;
        }
        rest.splice(to, 0, moving);
        const saved = await saveExceptions(router, rest);
        if (opts.json) {
          console.log(JSON.stringify(saved, null, 2));
          return;
        }
        console.log(chalk.green(`✓ Exception ${moving.id} moved to position ${to + 1} of ${rest.length}.`));
      } catch (err) { fail(err, opts.json); }
    });

  cmd.addCommand(exc);
  return cmd;
}

// ─── Model subcommand group ───────────────────────────────────────────────────

function makeModelSubCommand(): Command {
  const cmd = new Command('model').description('Manage target models for a router');

  cmd.command('list <router>')
    .description('List the models in a router (chat targets and embedding models for /v1/embeddings clients)')
    .addHelpText('after', `
Examples:
  routerly router model list my-api
`)
    .action(async (nameOrId: string) => {
      try {
        const router = await resolveRouter(nameOrId);
        if (router.models.length === 0) {
          console.log(chalk.yellow('No models configured for this router.'));
          return;
        }
        const known = await modelsById();
        const table = new Table({
          head: ['#', 'Model ID', 'Type', 'Status', 'Prompt'].map(h => chalk.cyan(h)),
        });
        for (const [i, m] of router.models.entries()) {
          const prompt = m.prompt ? (m.prompt.length > 60 ? m.prompt.slice(0, 57) + '…' : m.prompt) : chalk.gray('—');
          const inst = known.get(m.modelId);
          const status = inst ? modelStatusText(inst) : chalk.gray('—');
          const type = !inst ? chalk.gray('—') : (inst as { kind?: string }).kind ?? servingKind({ id: inst.upstreamModelId || inst.id, capabilities: inst.capabilities });
          table.push([String(i + 1), formatModelId(m.modelId), type, inst && isModelRoutable(inst) ? status : chalk.yellow(status), prompt]);
        }
        console.log(table.toString());
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  cmd.command('add <router> <model-id>')
    .description('Add a target model to a router')
    .addHelpText('after', `
Examples:
  routerly router model add my-api openai/gpt-5.2
  routerly router model add my-api anthropic/claude-opus-4-6 --prompt "Use for complex reasoning tasks"
`)
    .option('--prompt <text>', 'Routing guidance for the LLM routing policy (not sent upstream)')
    .action(async (nameOrId: string, modelId: string, opts: { prompt?: string }) => {
      if (modelId === PASSTHROUGH_MODEL_ID) {
        console.error(chalk.red('The pass-through entry cannot be added manually — it is always present on a passthrough-kind router.'));
        process.exit(1);
      }
      try {
        const router = await resolveRouter(nameOrId);
        if (router.models.find(m => m.modelId === modelId)) {
          console.log(chalk.yellow(`Model "${modelId}" is already in router "${router.name}".`));
          return;
        }
        const updatedModels = [...router.models, opts.prompt ? { modelId, prompt: opts.prompt } : { modelId }];
        const res = await routerWrite<{ warnings?: string[]; tokens?: unknown[] }>('PUT', router, '', {
          name: router.name, timeoutMs: router.timeoutMs, autoRouting: router.autoRouting,
          routingModelId: router.routingModelId, fallbackRoutingModelIds: router.fallbackRoutingModelIds,
          models: updatedModels,
        });
        for (const w of res?.warnings ?? []) console.error(chalk.yellow(`Warning: ${w}`));
        console.log(chalk.green(`✓ Model "${modelId}" added to router "${router.name}".`));
        // Saving never issues a token (RLY-634): say what is missing to reach the model.
        if (router.kind === 'passthrough' && res?.tokens?.length === 0) {
          console.log(chalk.yellow(`This router has no token of its own: to call it directly on /v1, run routerly router token create ${router.name}.`));
        }
        if (isLocalSlowModel(modelId) && isLowTimeoutMs(router.timeoutMs)) {
          console.log(chalk.yellow(`Warning: local model with a low timeout (${formatTimeout(router.timeoutMs)}); ${LOW_TIMEOUT_ADVICE}`));
        }
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  cmd.command('remove <router> <model-id>')
    .description('Remove a target model from a router')
    .addHelpText('after', `
Examples:
  routerly router model remove my-api openai/gpt-5.2
`)
    .action(async (nameOrId: string, modelId: string) => {
      if (modelId === PASSTHROUGH_MODEL_ID) {
        console.error(chalk.red('The pass-through entry cannot be removed — it is always present on a passthrough-kind router.'));
        process.exit(1);
      }
      try {
        const router = await resolveRouter(nameOrId);
        if (!router.models.find(m => m.modelId === modelId)) {
          console.error(chalk.red(`Model "${modelId}" is not in router "${router.name}".`));
          process.exit(1);
        }
        const updatedModels = router.models.filter(m => m.modelId !== modelId);
        await routerWrite<void>('PUT', router, '', {
          name: router.name, timeoutMs: router.timeoutMs, autoRouting: router.autoRouting,
          routingModelId: router.routingModelId, fallbackRoutingModelIds: router.fallbackRoutingModelIds,
          models: updatedModels,
        });
        console.log(chalk.green(`✓ Model "${modelId}" removed from router "${router.name}".`));
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  cmd.command('set-prompt <router> <model-id>')
    .description('Set or update the routing guidance for a model in a router (LLM routing policy only, not sent upstream)')
    .addHelpText('after', `
Examples:
  routerly router model set-prompt my-api openai/gpt-5.2 --prompt "Use for fast, simple tasks"

  # Clear the prompt
  routerly router model set-prompt my-api openai/gpt-5.2 --prompt ""
`)
    .requiredOption('--prompt <text>', 'New prompt text (use empty string to clear)')
    .action(async (nameOrId: string, modelId: string, opts: { prompt: string }) => {
      if (modelId === PASSTHROUGH_MODEL_ID) {
        console.error(chalk.red('The pass-through entry has no prompt — it forwards the request unmodified.'));
        process.exit(1);
      }
      try {
        const router = await resolveRouter(nameOrId);
        const entry = router.models.find(m => m.modelId === modelId);
        if (!entry) {
          console.error(chalk.red(`Model "${modelId}" is not in router "${router.name}".`));
          process.exit(1);
        }
        const updatedModels = router.models.map(m =>
          m.modelId === modelId
            ? opts.prompt ? { modelId, prompt: opts.prompt } : { modelId }
            : m
        );
        await routerWrite<void>('PUT', router, '', {
          name: router.name, timeoutMs: router.timeoutMs, autoRouting: router.autoRouting,
          routingModelId: router.routingModelId, fallbackRoutingModelIds: router.fallbackRoutingModelIds,
          models: updatedModels,
        });
        console.log(chalk.green(`✓ Prompt updated for "${modelId}" in "${router.name}".`));
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  cmd.command('reorder <router> <model-ids>')
    .description('Reorder target models (comma-separated list of model IDs in desired order)')
    .addHelpText('after', `
Examples:
  routerly router model reorder my-api openai/gpt-5.2,anthropic/claude-opus-4-6

  # Move the pass-through entry to the front of a passthrough router's model list
  routerly router model reorder my-api __passthrough__,openai/gpt-5.2
`)
    .action(async (nameOrId: string, modelIdsStr: string) => {
      try {
        const router = await resolveRouter(nameOrId);
        const order = modelIdsStr.split(',').map(s => s.trim()).filter(Boolean);
        const existing = router.models;
        // Unknown or repeated ids are refused before any write (ROUT-1116): a typo must not pass silently.
        const unknown = order.filter(id => !existing.some(m => m.modelId === id));
        const repeated = [...new Set(order.filter((id, i) => order.indexOf(id) !== i))];
        if (unknown.length || repeated.length) {
          const parts: string[] = [];
          if (unknown.length) parts.push(`not in "${router.name}": ${unknown.join(', ')}`);
          if (repeated.length) parts.push(`repeated: ${repeated.join(', ')}`);
          throw new Error(`Model order refused, nothing changed (${parts.join('; ')}). Run \`routerly router model list ${router.name}\` to see the models.`);
        }
        // Place models matching the order first, then append any not mentioned
        const reordered: RouterModelRef[] = [];
        for (const id of order) {
          const found = existing.find(m => m.modelId === id);
          if (found) reordered.push(found);
        }
        for (const m of existing) {
          if (!reordered.includes(m)) reordered.push(m);
        }
        await routerWrite<void>('PUT', router, '', {
          name: router.name, timeoutMs: router.timeoutMs, autoRouting: router.autoRouting,
          routingModelId: router.routingModelId, fallbackRoutingModelIds: router.fallbackRoutingModelIds,
          models: reordered,
        });
        console.log(chalk.green(`✓ Models reordered for "${router.name}".`));
        reordered.forEach((m, i) => console.log(chalk.gray(`  ${i + 1}. ${formatModelId(m.modelId)}`)));
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  return cmd;
}

// ─── Token subcommand group ───────────────────────────────────────────────────

function makeTokenSubCommand(): Command {
  const cmd = new Command('token').description('Manage router tokens');

  cmd.command('list <router>')
    .description('List all tokens for a router')
    .option('--json', 'Output raw JSON (includes each token\'s revision)')
    .addHelpText('after', `
Examples:
  routerly router token list my-api
  routerly router token list my-api --json
`)
    .action(async (nameOrId: string, opts: { json?: boolean }) => {
      try {
        const router = await resolveRouter(nameOrId);
        const tokens = router.tokens ?? [];
        if (opts.json) {
          console.log(JSON.stringify(tokens, null, 2));
          return;
        }
        if (tokens.length === 0) {
          console.log(chalk.yellow('No tokens found for this router.'));
          return;
        }
        const { users } = tokens.some(t => t.userId) ? await listUsersOrNone() : { users: [] };
        const table = new Table({
          head: ['ID', 'Snippet', 'User', 'Labels', 'Tags', 'Created', 'Last used', 'Per-model limits'].map(h => chalk.cyan(h)),
        });
        for (const t of tokens) {
          const labels = t.labels?.join(', ') || chalk.gray('—');
          const tags = t.tags && Object.keys(t.tags).length
            ? Object.entries(t.tags).map(([k, v]) => `${k}=${v}`).join(', ')
            : chalk.gray('—');
          const created = new Date(t.createdAt).toLocaleString('it-IT');
          const limits = t.models?.length
            ? t.models.map(m => `${m.modelId}(${m.limits?.length ?? 0}${m.limitsMode ? `, ${m.limitsMode}` : ''})`).join(', ')
            : chalk.gray('—');
          const lastUsed = t.lastUsedAt ? new Date(t.lastUsedAt).toLocaleString('it-IT') : chalk.gray('never');
          table.push([t.id, t.tokenSnippet + '…', t.userId ? userLabel(t.userId, users) : chalk.gray('—'), labels, tags, created, lastUsed, limits]);
        }
        console.log(table.toString());
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  addTokenValueOptions(cmd.command('create <router>')
    .description('Create a new token for a router, generated or given with --token / --token-stdin (token shown only once)')
    .addHelpText('after', `
Examples:
  routerly router token create my-api
  routerly router token create my-api --labels dev,staging
  routerly router token create my-api --scopes batch,internal
  printf %s "$TOKEN" | routerly router token create my-api --token-stdin

--token keeps the value in the shell history; --token-stdin does not.
`)
    .option('--user <user>', 'User (email or id) whose spend limits count the calls of this token')
    .option('--labels <tags>', 'Comma-separated labels for this token')
    .option('--scopes <list>', 'Comma-separated free-form scopes (e.g. batch,internal)')
    .option('--tag <kv>', 'Key=value tag metadata (repeatable)', (v, acc: string[]) => { acc.push(v); return acc; }, [] as string[]))
    .action(async (nameOrId: string, opts: { user?: string; labels?: string; scopes?: string; tag: string[] } & TokenValueOpts) => {
      try {
        const token = await readTokenValue(opts);
        const router = await resolveRouter(nameOrId);
        const labels = opts.labels ? opts.labels.split(',').map(s => s.trim()).filter(Boolean) : undefined;
        const scopes = opts.scopes ? opts.scopes.split(',').map(s => s.trim()).filter(Boolean) : undefined;
        const tags = parseTags(opts.tag);
        const userId = opts.user !== undefined ? await resolveUserRef(opts.user) : undefined;
        const res = await api<{ token: string; tokenInfo: { id: string; tokenSnippet: string; createdAt: string } }>(
          'POST',
          `/api/routers/${encodeURIComponent(router.id)}/tokens`,
          { ...(token !== undefined ? { token } : {}), ...(labels ? { labels } : {}), ...(scopes ? { scopes } : {}), ...(tags ? { tags } : {}), ...(userId !== undefined ? { userId } : {}) }
        );
        console.log(chalk.green(`✓ Token created for router "${router.name}".`));
        console.log(chalk.bold('\nToken (save this — shown only once):'));
        console.log(chalk.yellow(res.token));
        console.log(chalk.gray(`  ID:      ${res.tokenInfo.id}`));
        console.log(chalk.gray(`  Snippet: ${res.tokenInfo.tokenSnippet}…`));
        if (labels?.length) console.log(chalk.gray(`  Labels:  ${labels.join(', ')}`));
        if (scopes?.length) console.log(chalk.gray(`  Scopes:  ${scopes.join(', ')}`));
        if (tags) console.log(chalk.gray(`  Tags:    ${Object.entries(tags).map(([k, v]) => `${k}=${v}`).join(', ')}`));
      } catch (err) {
        console.error(chalk.red(`Error: ${errorText(err)}`));
        process.exit(1);
      }
    });

  cmd.command('edit <router> <token-id>')
    .description('Edit labels, user or per-model limits of a token')
    .option('--user <user>', 'Assign the token to a user (email or id)')
    .option('--clear-user', 'Remove the user from the token')
    .addHelpText('after', `
Limit spec format:
  <model-id>:<metric>:period:<period>:<value>
  <model-id>:<metric>:rolling:<amount>:<unit>:<value>

Metrics:  cost | calls | input_tokens | output_tokens | total_tokens
Periods:  hourly | daily | weekly | monthly | yearly
Units:    second | minute | hour | day | week | month

Examples:
  # Update labels
  routerly router token edit my-api <token-id> --labels prod,v2

  # Update access scopes
  routerly router token edit my-api <token-id> --scopes batch,internal

  # Add a cost limit on a specific model
  routerly router token edit my-api <token-id> --add-limit "openai/gpt-5.2:cost:period:hourly:10"

  # Add a rolling calls limit
  routerly router token edit my-api <token-id> --add-limit "anthropic/claude-opus-4-6:calls:rolling:1:day:100"

  # Remove a limit
  routerly router token edit my-api <token-id> --remove-limit "openai/gpt-5.2:cost:period:hourly"

  # Stack the token limits on the router limits (replace | extend | disable)
  routerly router token edit my-api <token-id> --limits-mode "openai/gpt-5.2:extend"
`)
    .option('--labels <tags>', 'Comma-separated labels (replaces existing labels)')
    .option('--scopes <list>', 'Comma-separated access scopes (replaces existing scopes)')
    .option('--tag <kv>', 'Key=value tag (repeatable; replaces all existing tags)', (v, acc: string[]) => { acc.push(v); return acc; }, [] as string[])
    .option('--add-limit <spec>', 'Add a per-model limit (repeatable)', (v, acc: string[]) => { acc.push(v); return acc; }, [] as string[])
    .option('--remove-limit <spec>', 'Remove a limit: <model>:<metric>:<windowType> (repeatable)', (v, acc: string[]) => { acc.push(v); return acc; }, [] as string[])
    .option('--limits-mode <spec>', 'Set how a model\'s token limits combine with the router limits: <model>:replace|extend|disable (repeatable)', (v, acc: string[]) => { acc.push(v); return acc; }, [] as string[])
    .action(async (nameOrId: string, tokenId: string, opts: { labels?: string; scopes?: string; tag: string[]; addLimit: string[]; removeLimit: string[]; limitsMode: string[]; user?: string; clearUser?: boolean }) => {
      try {
        if (opts.user !== undefined && opts.clearUser) {
          console.error(chalk.red('Error: --user and --clear-user cannot be used together.'));
          process.exit(1);
        }
        const router = await resolveRouter(nameOrId);
        const token = (router.tokens ?? []).find(t => t.id === tokenId);
        if (!token) {
          console.error(chalk.red(`Token "${tokenId}" not found in router "${router.name}".`));
          process.exit(1);
        }

        // Build updated models (per-token limit overrides)
        let models: TokenModelRef[] = token.models ? JSON.parse(JSON.stringify(token.models)) : [];

        for (const spec of opts.addLimit) {
          const { id: modelId, limit } = parseLimitSpec(spec);
          let entry = models.find(m => m.modelId === modelId);
          if (!entry) { entry = { modelId, limits: [] }; models.push(entry); }
          if (!entry.limits) entry.limits = [];
          entry.limits.push(limit);
        }

        for (const spec of opts.removeLimit) {
          const parts = spec.split(':');
          const [rmModelId, rmMetric, rmWindowType] = parts as [string, string, string];
          const entry = models.find(m => m.modelId === rmModelId);
          if (entry?.limits) {
            entry.limits = entry.limits.filter(l =>
              !(l.metric === rmMetric && l.windowType === rmWindowType)
            );
            if (entry.limits.length === 0) delete (entry as Partial<TokenModelRef>).limits;
          }
        }

        for (const spec of opts.limitsMode) {
          const sep = spec.lastIndexOf(':');
          const modelId = spec.slice(0, sep);
          const mode = spec.slice(sep + 1);
          if (sep < 1 || !['replace', 'extend', 'disable'].includes(mode)) {
            console.error(chalk.red(`Invalid --limits-mode "${spec}". Expected <model>:replace|extend|disable.`));
            process.exit(1);
          }
          let entry = models.find(m => m.modelId === modelId);
          if (!entry) { entry = { modelId }; models.push(entry); }
          entry.limitsMode = mode as LimitsMode;
        }

        // Remove entries with no limits left and no mode set
        models = models.filter(m => (m.limits && m.limits.length > 0) || m.limitsMode);

        const labels = opts.labels ? opts.labels.split(',').map(s => s.trim()).filter(Boolean) : token.labels;
        const scopes = opts.scopes ? opts.scopes.split(',').map(s => s.trim()).filter(Boolean) : token.scopes;
        const tags = opts.tag.length ? parseTags(opts.tag) : token.tags;
        const userId = opts.clearUser ? null : opts.user !== undefined ? await resolveUserRef(opts.user) : undefined;
        const limitFlags = opts.addLimit.length + opts.removeLimit.length + opts.limitsMode.length > 0;
        await routerWrite<void>('PUT', { ...router, revision: token.revision }, `/tokens/${encodeURIComponent(tokenId)}`, {
          ...(limitFlags || token.models?.length ? { models } : {}),
          ...(userId !== undefined ? { userId } : {}),
          ...(labels !== undefined ? { labels } : {}),
          ...(scopes !== undefined ? { scopes } : {}),
          ...(tags !== undefined ? { tags } : {}),
        });
        console.log(chalk.green(`✓ Token "${tokenId}" updated in router "${router.name}".`));
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  cmd.command('remove <router> <token-id>')
    .description('Delete a token from a router')
    .addHelpText('after', `
Examples:
  routerly router token remove my-api <token-id>
`)
    .action(async (nameOrId: string, tokenId: string) => {
      try {
        const router = await resolveRouter(nameOrId);
        await api<void>('DELETE', `/api/routers/${encodeURIComponent(router.id)}/tokens/${encodeURIComponent(tokenId)}`);
        console.log(chalk.green(`✓ Token removed from router "${router.name}".`));
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          console.error(chalk.red(`Token "${tokenId}" not found.`));
        } else if (!(err instanceof ApiError)) {
          console.error(chalk.red(`Error: ${(err as Error).message}`));
        } else {
          console.error(chalk.red(`Error: ${err.message}`));
        }
        process.exit(1);
      }
    });

  return cmd;
}

// ─── Member subcommand group ──────────────────────────────────────────────────

function makeMemberCommand(): Command {
  const cmd = new Command('member').description('Manage router members');

  cmd.command('list <router>')
    .description('List members of a router')
    .option('--json', 'Output raw JSON (includes each member\'s revision)')
    .addHelpText('after', `
Examples:
  routerly router member list my-api
  routerly router member list my-api --json
`)
    .action(async (nameOrId: string, opts: { json?: boolean }) => {
      try {
        const router = await resolveRouter(nameOrId);
        const members = router.members ?? [];
        if (opts.json) {
          console.log(JSON.stringify(members, null, 2));
          return;
        }
        if (members.length === 0) {
          console.log(chalk.yellow('No members in this router.'));
          return;
        }
        const { users, readable } = await listUsersOrNone();
        const table = new Table({
          head: ['Email', 'Role', 'Access', 'User ID'].map(h => chalk.cyan(h)),
        });
        for (const m of members) {
          const email = userLabel(m.userId, users);
          table.push([email, m.role, m.origin === 'creator' ? 'creator' : 'assigned', chalk.gray(m.userId)]);
        }
        console.log(table.toString());
        if (!readable) console.log(chalk.gray(EMAILS_NOT_READABLE.trim()));
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  cmd.command('add <router>')
    .description('Add a user to a router')
    .addHelpText('after', `
Roles: viewer | editor | admin

Examples:
  routerly router member add my-api --email alice@example.com --role editor
  routerly router member add my-api --email bob@example.com --role viewer
`)
    .requiredOption('--email <email>', 'User email')
    .requiredOption('--role <role>', 'Role to assign (viewer, editor, admin)')
    .action(async (nameOrId: string, opts: { email: string; role: string }) => {
      try {
        const [router, userId] = await Promise.all([
          resolveRouter(nameOrId),
          resolveUserId(opts.email),
        ]);
        await api<void>('POST', `/api/routers/${encodeURIComponent(router.id)}/members`, {
          userId,
          role: opts.role,
        });
        console.log(chalk.green(`✓ "${opts.email}" added to "${router.name}" as ${opts.role}.`));
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          console.error(chalk.red(`User "${opts.email}" is already a member of this router.`));
        } else if (!(err instanceof ApiError)) {
          console.error(chalk.red(`Error: ${(err as Error).message}`));
        } else {
          console.error(chalk.red(`Error: ${err.message}`));
        }
        process.exit(1);
      }
    });

  cmd.command('set-role <router>')
    .description('Change the role of a router member')
    .addHelpText('after', `
Roles: viewer | editor | admin

Examples:
  routerly router member set-role my-api --email alice@example.com --role admin
`)
    .requiredOption('--email <email>', 'User email')
    .requiredOption('--role <role>', 'New role (viewer, editor, admin)')
    .action(async (nameOrId: string, opts: { email: string; role: string }) => {
      try {
        const [router, userId] = await Promise.all([
          resolveRouter(nameOrId),
          resolveUserId(opts.email),
        ]);
        await routerWrite<void>('PUT', { ...router, revision: router.members?.find(m => m.userId === userId)?.revision }, `/members/${encodeURIComponent(userId)}`, { role: opts.role });
        console.log(chalk.green(`✓ "${opts.email}" role updated to "${opts.role}" in "${router.name}".`));
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  cmd.command('remove <router>')
    .description('Remove a user from a router')
    .addHelpText('after', `
Examples:
  routerly router member remove my-api --email alice@example.com
`)
    .requiredOption('--email <email>', 'User email to remove')
    .action(async (nameOrId: string, opts: { email: string }) => {
      try {
        const [router, userId] = await Promise.all([
          resolveRouter(nameOrId),
          resolveUserId(opts.email),
        ]);
        await api<void>('DELETE', `/api/routers/${encodeURIComponent(router.id)}/members/${encodeURIComponent(userId)}`);
        console.log(chalk.green(`✓ "${opts.email}" removed from router "${router.name}".`));
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          console.error(chalk.red(`"${opts.email}" is not a member of this router.`));
        } else if (!(err instanceof ApiError)) {
          console.error(chalk.red(`Error: ${(err as Error).message}`));
        } else {
          console.error(chalk.red(`Error: ${err.message}`));
        }
        process.exit(1);
      }
    });

  return cmd;
}


// ─── Guardrail helpers ────────────────────────────────────────────────────────

function rulesSummary(rule: GuardrailRule): string {
  let detail: string;
  switch (rule.type) {
    case 'regex': detail = `${(rule.config as RegexGuardConfig).patterns.length} pattern(s)`; break;
    case 'semantic': {
      const c = rule.config as SemanticGuardConfig;
      const semFb = c.fallbackModelIds?.length ? ` (+${c.fallbackModelIds.length} fallback)` : '';
      detail = `model: ${c.embeddingModelId}, ${c.examples.length} example(s), threshold: ${c.threshold ?? 0.82}${semFb}`; break;
    }
    case 'topic': {
      const c = rule.config as TopicGuardConfig;
      const topicFb = c.fallbackModelIds?.length ? ` (+${c.fallbackModelIds.length} fallback)` : '';
      detail = c.modelId ? `model: ${c.modelId}, threshold: ${c.threshold ?? 0.5}${topicFb}` : `topics: ${c.allowedTopics.slice(0, 40)}`; break;
    }
    case 'moderation': {
      const c = rule.config as ModerationGuardConfig;
      const modFb = c.fallbackModelIds?.length ? ` (+${c.fallbackModelIds.length} fallback)` : '';
      detail = c.modelId ? `model: ${c.modelId}, threshold: ${c.threshold ?? 0.5}${modFb}` : 'inject-only'; break;
    }
  }
  // block/log/judge-response are fixed invariants for judged rules — no signal.
  // Only the inject flag varies independently of the Target column.
  const inj = rule.inject ? ' [inject]' : '';
  const rounds = rule.requestRounds === 'first' ? ' [first round only]' : '';
  const reads = judgesRequests(rule.target) ? ` [reads: ${rule.requestScope ?? 'new'}]` : '';
  return `${detail}${inj}${rounds}${reads}`;
}

async function runAddRuleWizard(): Promise<GuardrailRule> {
  // ponytail: Inquirer 13 prompt() has no generic overload — cast after
  const typeAns = await ask([{
    type: 'select',
    name: 'type',
    message: 'Rule type:',
    choices: [
      { name: 'regex       - Block requests/responses matching regex patterns', value: 'regex' },
      { name: 'semantic    - Block semantically similar content using embeddings', value: 'semantic' },
      { name: 'topic       - Block off-topic requests using LLM judge', value: 'topic' },
      { name: 'moderation  - Detect harmful content using LLM judge', value: 'moderation' },
    ],
  }]) as { type: GuardrailRuleType };
  const type = typeAns.type;

  // Scope. regex/semantic scan one side (request/response/both). topic/moderation use
  // three independent flags: request/response judge that side, inject steers the
  // outgoing system prompt. At least one required; inject-only omits the judge.
  let target: 'request' | 'response' | 'both' | undefined;
  let inject = false;
  if (type === 'topic' || type === 'moderation') {
    const scopeAns = await ask([{
      type: 'checkbox',
      name: 'scope',
      message: 'Apply to:',
      choices: [
        { name: 'request  - judge the request', value: 'request' },
        { name: 'inject   - inject the rule into the request system prompt (steer, no block)', value: 'inject' },
        { name: 'response - judge the response', value: 'response' },
      ],
      validate: (v: readonly string[]) => v.length > 0 || 'Select at least one',
    }]) as { scope: string[] };
    const req = scopeAns.scope.includes('request');
    const res = scopeAns.scope.includes('response');
    inject = scopeAns.scope.includes('inject');
    target = req && res ? 'both' : req ? 'request' : res ? 'response' : undefined;
  } else {
    const targetAns = await ask([{
      type: 'select',
      name: 'target',
      message: 'Apply to:',
      choices: ['request', 'response', 'both'],
    }]) as { target: 'request' | 'response' | 'both' };
    target = targetAns.target;
  }
  const judgeActive = !!target; // a side is judged/scanned
  const injectOnly = !judgeActive; // topic/moderation with inject only, no judge
  // Judged rules always block + log (fixed invariants). inject-only rules only steer.
  if (inject) {
    console.log(chalk.yellow('  Note: injection appends the rule instruction to the outgoing request payload. No extra model call is made and nothing is blocked; the serving model self-enforces.'));
  }

  let config: GuardrailRule['config'];

  if (type === 'regex') {
    const ans = await ask([{
      type: 'input',
      name: 'patterns',
      message: 'Patterns (comma-separated regex):',
      validate: (v: string) => v.trim().length > 0 || 'At least one pattern required',
    }]) as { patterns: string };
    const rc: RegexGuardConfig = { patterns: ans.patterns.split(',').map((s: string) => s.trim()).filter(Boolean) };
    config = rc;

  } else if (type === 'semantic') {
    const ans = await ask([
      { type: 'input', name: 'embeddingModelId', message: 'Embedding model ID:', validate: (v: string) => v.trim().length > 0 || 'Required' },
      { type: 'input', name: 'examples', message: 'Example texts to block (comma-separated):', validate: (v: string) => v.trim().length > 0 || 'At least one example required' },
      { type: 'input', name: 'threshold', message: 'Similarity threshold (0-1, default 0.82):', default: '0.82' },
    ]) as { embeddingModelId: string; examples: string; threshold: string };
    const sc: SemanticGuardConfig = {
      embeddingModelId: ans.embeddingModelId.trim(),
      examples: ans.examples.split(',').map((s: string) => s.trim()).filter(Boolean),
      threshold: parseFloat(ans.threshold),
    };
    const fbSemantic = await ask([{
      type: 'input',
      name: 'fallbackModelIds',
      message: 'Fallback embedding model IDs (comma-separated, leave empty for none):',
      default: '',
    }]) as { fallbackModelIds: string };
    const semFallbacks = fbSemantic.fallbackModelIds.split(',').map((s: string) => s.trim()).filter((s: string) => s && s !== sc.embeddingModelId);
    if (semFallbacks.length) sc.fallbackModelIds = semFallbacks;
    config = sc;

  } else if (type === 'topic') {
    const topicAns = await ask([
      { type: 'input', name: 'allowedTopics', message: 'Allowed topics (describe in natural language):', validate: (v: string) => v.trim().length > 0 || 'Required' },
    ]) as { allowedTopics: string };
    const tc: TopicGuardConfig = { allowedTopics: topicAns.allowedTopics.trim() };
    if (!injectOnly) {
      const jAns = await ask([
        { type: 'input', name: 'modelId', message: 'Judge model ID:', validate: (v: string) => v.trim().length > 0 || 'Required' },
        { type: 'input', name: 'threshold', message: 'On-topic score threshold (0-1, default 0.5):', default: '0.5' },
        { type: 'input', name: 'fallbackModelIds', message: 'Fallback judge model IDs (comma-separated, leave empty for none):', default: '' },
      ]) as { modelId: string; threshold: string; fallbackModelIds: string };
      tc.modelId = jAns.modelId.trim();
      tc.threshold = parseFloat(jAns.threshold);
      const topicFallbacks = jAns.fallbackModelIds.split(',').map((s: string) => s.trim()).filter((s: string) => s && s !== tc.modelId);
      if (topicFallbacks.length) tc.fallbackModelIds = topicFallbacks;
    }
    config = tc;

  } else {
    // moderation — instructions/policy required (inject-only injects it; judged uses it as
    // the classifier prompt). Mirrors the dashboard's mandatory Custom instructions field.
    const spAns = await ask([{
      type: 'input',
      name: 'systemPrompt',
      message: 'Moderation policy (plain words; the judge scores how much content violates it):',
      validate: (v: string) => v.trim().length > 0 || 'Required',
    }]) as { systemPrompt: string };
    const mc: ModerationGuardConfig = { systemPrompt: spAns.systemPrompt.trim() };
    if (!injectOnly) {
      const jAns = await ask([
        { type: 'input', name: 'modelId', message: 'Judge model ID:', validate: (v: string) => v.trim().length > 0 || 'Required' },
        { type: 'input', name: 'threshold', message: 'Harm score threshold (0-1, default 0.5):', default: '0.5' },
        { type: 'input', name: 'fallbackModelIds', message: 'Fallback judge model IDs (comma-separated, leave empty for none):', default: '' },
      ]) as { modelId: string; threshold: string; fallbackModelIds: string };
      mc.modelId = jAns.modelId.trim();
      mc.threshold = parseFloat(jAns.threshold);
      const modFallbacks = jAns.fallbackModelIds.split(',').map((s: string) => s.trim()).filter((s: string) => s && s !== mc.modelId);
      if (modFallbacks.length) mc.fallbackModelIds = modFallbacks;
    }
    config = mc;
  }

  const rule: GuardrailRule = { type, config };
  if (target) rule.target = target;
  if (judgeActive) { rule.block = true; rule.log = true; }
  if (judgeActive && (type === 'topic' || type === 'moderation')) rule.useJudgeResponse = true;
  if (inject) rule.inject = true;
  if (judgesRequests(target)) {
    const answer = await ask([{
      type: 'select',
      name: 'requestScope',
      message: 'Which text of the request is checked:',
      choices: [
        { name: 'new          - all new text, system prompts and tool results included', value: 'new' },
        { name: "user         - the user's text only", value: 'user' },
        { name: 'conversation - the whole conversation', value: 'conversation' },
      ],
      default: 'new',
    }]) as { requestScope?: GuardrailScope } | undefined;
    if (answer?.requestScope && answer.requestScope !== 'new') rule.requestScope = answer.requestScope;
  }
  return rule;
}

// ─── Main router command ─────────────────────────────────────────────────────

// ─── call-config ─────────────────────────────────────────────────────────────

function cliFail(message: string): never {
  console.error(chalk.red(message));
  process.exit(1);
}

function pickLevel(flag: string, raw: string): CallLevel | 'unset' {
  if (raw === 'unset' || raw === 'low' || raw === 'medium' || raw === 'high') return raw;
  return cliFail(`${flag} must be one of: low, medium, high, unset.`);
}

/** Parses `--client-values effort=override,verbosity=keep`. */
function parseClientValues(raw: string): NonNullable<CallConfig['clientValues']> {
  const out: NonNullable<CallConfig['clientValues']> = {};
  for (const pair of raw.split(',').map(s => s.trim()).filter(Boolean)) {
    const [setting, policy, ...rest] = pair.split('=');
    if (!(CALL_SETTINGS as readonly string[]).includes(setting ?? '') || rest.length || (policy !== 'keep' && policy !== 'override')) {
      cliFail(`--client-values entries must look like <setting>=<keep|override>, setting one of: ${CALL_SETTINGS.join(', ')}. Got "${pair}".`);
    }
    out[setting as keyof typeof out] = policy as 'keep' | 'override';
  }
  return out;
}

/** Parses `--thresholds <medium>,<high>`: positive integers, medium below high. */
function parseThresholds(raw: string): { mediumFromTokens: number; highFromTokens: number } {
  const [medium, high, ...rest] = raw.split(',').map(s => Number(s.trim()));
  if (medium === undefined || high === undefined || rest.length || ![medium, high].every(n => Number.isInteger(n) && n > 0) || medium >= high) {
    cliFail('--thresholds must be <medium>,<high>: two positive integers (estimated input tokens) with medium below high.');
  }
  return { mediumFromTokens: medium, highFromTokens: high };
}

interface CallConfigSetOpts {
  enable?: boolean; disable?: boolean; tier?: string; effort?: string; maxOutputTokens?: string;
  verbosity?: string; clientValues?: string; thresholds?: string; policies?: string; policyMode?: string;
  mediumFromOutputTokens?: string; highFromOutputTokens?: string; fromFile?: string; fixedEffort?: string; json?: boolean;
}

/** `--medium-from-output-tokens` / `--high-from-output-tokens`: a positive integer, or none/unset to stop using it. */
function parseOutputThreshold(flag: string, raw: string): number | undefined {
  if (raw === 'none' || raw === 'unset' || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) cliFail(`${flag} must be a positive integer (output tokens requested by the client), or none.`);
  return n;
}

/** Router PUT needs the identity fields; mirrors `router routing update`. */
function callConfigBody(router: RouterConfig, callConfig: CallConfig | null): Record<string, unknown> {
  return { name: router.name, models: router.models, callConfig };
}

function makeCallConfigCommand(): Command {
  const cmd = new Command('call-config').description('Manage how models are called (effort, max output tokens, verbosity) by request complexity')
    .addHelpText('after', `\n${CALL_CONFIG_EXPLANATION}\n`);

  cmd.command('show <router>')
    .description('Show the call configuration in force for a router and where it comes from')
    .option('--json', 'Output raw JSON')
    .addHelpText('after', `
Examples:
  routerly router call-config show my-api
  routerly router call-config show my-api --json
`)
    .action(async (nameOrId: string, opts: { json?: boolean }) => {
      try {
        const router = await resolveRouter(nameOrId);
        // A bound routing profile wins entirely over the router's own config.
        let source: 'router' | 'profile' = 'router';
        let callConfig = router.callConfig;
        if (router.routingProfileId) {
          const profiles = await api<Profile[]>('GET', '/api/profiles?kind=routing');
          const profile = profiles.find(p => p.id === router.routingProfileId);
          if (profile?.kind === 'routing') {
            source = 'profile';
            callConfig = profile.callConfig;
          }
        }
        if (opts.json) {
          console.log(JSON.stringify({ source, ...(source === 'profile' ? { profileId: router.routingProfileId } : {}), callConfig: callConfig ?? null }, null, 2));
          return;
        }
        console.log(chalk.bold(`\nCall configuration — ${router.name}`));
        console.log(chalk.gray('  Source:        ') + (source === 'profile' ? `routing profile "${router.routingProfileId}"` : 'router'));
        printCallConfig(callConfig);
        for (const w of callConfigWarningLines(callConfig)) console.log(chalk.yellow(`  Warning: ${w}`));
        console.log('');
      } catch (err) {
        cliFail(`Error: ${(err as Error).message}`);
      }
    });

  cmd.command('preview <router>')
    .description('Show how a request of a given size would be called with the configuration in force')
    .requiredOption('--tokens <n>', 'Estimated input tokens of the example request')
    .option('--output-tokens <n>', 'Output tokens the example request asks for (max_tokens); counts only with output thresholds')
    .option('--tools', 'The example request carries tools (at least medium)')
    .option('--json', 'Output { tier, applied, reason } as JSON (reason: off | no_policy | null)')
    .addHelpText('after', `
Examples:
  routerly router call-config preview my-api --tokens 500
  routerly router call-config preview my-api --tokens 3000 --tools
  routerly router call-config preview my-api --tokens 100 --output-tokens 20000
`)
    .action(async (nameOrId: string, opts: { tokens: string; outputTokens?: string; tools?: boolean; json?: boolean }) => {
      try {
        const tokens = Number(opts.tokens);
        if (!Number.isInteger(tokens) || tokens < 0) throw new Error('--tokens must be an integer of 0 or more');
        const outputTokens = opts.outputTokens !== undefined ? Number(opts.outputTokens) : undefined;
        if (outputTokens !== undefined && (!Number.isInteger(outputTokens) || outputTokens < 1)) throw new Error('--output-tokens must be a positive integer');
        const router = await resolveRouter(nameOrId);
        let callConfig = router.callConfig;
        if (router.routingProfileId) {
          const profiles = await api<Profile[]>('GET', '/api/profiles?kind=routing');
          const profile = profiles.find(p => p.id === router.routingProfileId);
          if (profile?.kind === 'routing') callConfig = profile.callConfig;
        }
        if (opts.json) {
          console.log(JSON.stringify(callConfig ? previewCallConfig(callConfig, tokens, opts.tools === true, outputTokens) : { reason: 'off', tier: null, applied: null }, null, 2));
          return;
        }
        console.log(callConfig ? previewCallConfigText(callConfig, tokens, opts.tools === true, outputTokens) : 'Call configuration is not configured: nothing is changed on the call.');
      } catch (err) {
        cliFail(`Error: ${(err as Error).message}`);
      }
    });

  cmd.command('set <router>')
    .description('Create or modify the router call configuration (only the options you pass change)')
    .option('--enable', 'Turn the call configuration on')
    .option('--disable', 'Turn it off (tier data is kept)')
    .option('--tier <tier>', `Tier the settings below apply to: ${CALL_TIERS.join(', ')}`)
    .option('--effort <level>', 'Reasoning effort for --tier: low, medium, high or unset')
    .option('--max-output-tokens <n>', `Output token cap for --tier (${CALL_MAX_OUTPUT_TOKENS_MIN}-${CALL_MAX_OUTPUT_TOKENS_MAX}) or unset. A hard cap: longer answers are cut`)
    .option('--verbosity <level>', 'Verbosity for --tier: low, medium, high or unset')
    .option('--client-values <list>', 'Per-setting policy, e.g. effort=override,verbosity=keep (keep = respect what the client sent)')
    .option('--thresholds <medium>,<high>', 'Estimated input tokens at which the medium and high tiers start')
    .option('--policies <list>', 'Ordered policies that decide the tier, first = most relevant: tokens, llm=<model>[>reserve...][@ms], decision=<model>[>reserve...][@ms]; "-" before a name switches it off; "none" = no policy')
    .option('--policy-mode <list>', 'Mode of the model policies: llm=values,decision=tier (values = the model also proposes effort, max output tokens and verbosity inside the range of the tier columns; tier = default)')
    .option('--medium-from-output-tokens <n|none>', 'Output tokens requested by the client (max_tokens) from which the tier is at least medium; none = not used')
    .option('--high-from-output-tokens <n|none>', 'Output tokens requested by the client from which the tier is high; none = not used')
    .option('--from-file <path>', 'Replace the whole config from a JSON file (applied before the other options)')
    .option('--fixed-effort <on|off>', "Fixed effort per task: a task's tool steps keep the effort of its first round (off when absent; a config enabled for the first time starts on)")
    .option('--json', 'Output the saved router as JSON')
    .addHelpText('after', `
Examples:
  routerly router call-config set my-api --policies tokens          # turn the mechanical policy on
  routerly router call-config set my-api --policies none
  routerly router call-config set my-api --policies llm=openai/gpt-5-nano@5000,tokens
  routerly router call-config set my-api --policies llm=openai/gpt-5-nano>openai/gpt-5-mini@8000,tokens   # reserve after ">", tried in order
  routerly router call-config set my-api --policy-mode llm=values
  routerly router call-config set my-api --high-from-output-tokens 16000
  routerly router call-config set my-api --enable --tier low --effort low --max-output-tokens 512
  routerly router call-config set my-api --tier high --effort high --max-output-tokens unset
  routerly router call-config set my-api --client-values effort=override --thresholds 3000,20000
  routerly router call-config set my-api --from-file call-config.json
  routerly router call-config set my-api --fixed-effort off
`)
    .action(async (nameOrId: string, opts: CallConfigSetOpts) => {
      try {
        if (opts.enable && opts.disable) cliFail('Error: --enable and --disable are mutually exclusive.');
        const tierSettings = [opts.effort, opts.maxOutputTokens, opts.verbosity].some(v => v !== undefined);
        if (tierSettings && !opts.tier) cliFail('Error: --effort, --max-output-tokens and --verbosity need --tier.');
        if (opts.tier && !(CALL_TIERS as readonly string[]).includes(opts.tier)) cliFail(`Error: --tier must be one of: ${CALL_TIERS.join(', ')}.`);
        if (opts.tier && !tierSettings) cliFail('Error: --tier needs at least one of --effort, --max-output-tokens, --verbosity.');
        if (Object.entries(opts).every(([k, v]) => k === 'json' || v === undefined)) cliFail('Error: nothing to set. Pass at least one option (see --help).');
        const fixedEffort = opts.fixedEffort === undefined ? undefined : parseFixedEffort(opts.fixedEffort);

        const router = await resolveRouter(nameOrId);
        const cc: CallConfig = opts.fromFile
          ? readCallConfigArg(`@${opts.fromFile}`) as CallConfig
          : structuredClone(router.callConfig ?? { enabled: false, tiers: {} });
        if (typeof cc !== 'object' || cc === null || Array.isArray(cc)) cliFail('Error: the call configuration file must contain a JSON object.');
        if (fixedEffort !== undefined && !router.callConfig && !opts.fromFile && !opts.enable) cliFail('Error: This router has no call configuration: add --enable or --from-file.');
        cc.tiers ??= {};
        if (opts.enable) cc.enabled = true;
        if (opts.disable) cc.enabled = false;
        if (opts.tier) {
          const tier = opts.tier as CallTier;
          const next: CallSettings = { ...cc.tiers[tier] };
          if (opts.effort !== undefined) {
            const v = pickLevel('--effort', opts.effort);
            if (v === 'unset') delete next.effort; else next.effort = v;
          }
          if (opts.verbosity !== undefined) {
            const v = pickLevel('--verbosity', opts.verbosity);
            if (v === 'unset') delete next.verbosity; else next.verbosity = v;
          }
          if (opts.maxOutputTokens !== undefined) {
            if (opts.maxOutputTokens === 'unset') delete next.maxOutputTokens;
            else {
              const n = Number(opts.maxOutputTokens);
              if (!Number.isInteger(n) || n < CALL_MAX_OUTPUT_TOKENS_MIN || n > CALL_MAX_OUTPUT_TOKENS_MAX) {
                cliFail(`Error: --max-output-tokens must be an integer from ${CALL_MAX_OUTPUT_TOKENS_MIN} to ${CALL_MAX_OUTPUT_TOKENS_MAX}, or unset.`);
              }
              next.maxOutputTokens = n;
            }
          }
          if (Object.keys(next).length) cc.tiers[tier] = next; else delete cc.tiers[tier];
        }
        if (opts.clientValues) cc.clientValues = { ...cc.clientValues, ...parseClientValues(opts.clientValues) };
        if (opts.thresholds) cc.thresholds = { ...cc.thresholds, ...parseThresholds(opts.thresholds) };
        for (const [flag, key, raw] of [
          ['--medium-from-output-tokens', 'mediumFromOutputTokens', opts.mediumFromOutputTokens],
          ['--high-from-output-tokens', 'highFromOutputTokens', opts.highFromOutputTokens],
        ] as const) {
          if (raw === undefined) continue;
          const n = parseOutputThreshold(flag, raw);
          const next = { ...cc.thresholds };
          if (n === undefined) delete next[key]; else next[key] = n;
          if (Object.keys(next).length) cc.thresholds = next; else delete cc.thresholds;
        }
        if (opts.policies) {
          cc.policies = parseCallPolicies(opts.policies);
        }
        if (opts.policyMode) cc.policies = applyPolicyModes(cc, opts.policyMode);
        // An enabled config must list its policies (no default any more, the API answers 400 otherwise): keep the meaning, none on.
        if (cc.enabled && cc.policies === undefined) cc.policies = [];
        const fixedEffortLines = applyFixedEffort(cc, { flag: fixedEffort, hadSaved: router.callConfig !== undefined, fromJson: opts.fromFile !== undefined && 'fixedEffortPerTask' in cc });

        if (router.routingProfileId) {
          console.error(chalk.yellow(`Warning: router "${router.name}" is bound to routing profile "${router.routingProfileId}"; the profile's call configuration is in force, this router's own is ignored until the profile is unbound.`));
        }
        const saved = await routerWrite<RouterConfig>('PUT', router, '', callConfigBody(router, cc));
        if (opts.json) {
          console.log(JSON.stringify(saved, null, 2));
          return;
        }
        console.log(chalk.green(`✓ Call configuration saved for "${router.name}" (${cc.enabled ? 'enabled' : 'disabled'}).`));
        for (const l of fixedEffortLines) console.log(l);
        for (const w of callConfigWarningLines(cc)) console.log(chalk.yellow(`Warning: ${w}`));
      } catch (err) {
        fail(err, opts.json);
      }
    });

  cmd.command('clear <router>')
    .description('Remove the call configuration of a router')
    .option('--json', 'Output the saved router as JSON')
    .addHelpText('after', `
Examples:
  routerly router call-config clear my-api
`)
    .action(async (nameOrId: string, opts: { json?: boolean }) => {
      try {
        const router = await resolveRouter(nameOrId);
        const saved = await routerWrite<RouterConfig>('PUT', router, '', callConfigBody(router, null));
        if (opts.json) {
          console.log(JSON.stringify(saved, null, 2));
          return;
        }
        console.log(chalk.green(`✓ Call configuration cleared for "${router.name}".`));
      } catch (err) {
        fail(err, opts.json);
      }
    });

  return cmd;
}

// ─── privacy ─────────────────────────────────────────────────────────────────

interface PrivacySetOpts {
  zeroRetention?: boolean; trainingUse?: boolean; regions?: string; verifiedOnly?: boolean; fromFile?: string; json?: boolean;
}

/** Router PUT needs the identity fields; mirrors `callConfigBody`. */
function privacyBody(router: RouterConfig, privacyRequirements: PrivacyRequirements | null): Record<string, unknown> {
  return { name: router.name, models: router.models, privacyRequirements };
}

function makePrivacyCommand(): Command {
  const cmd = new Command('privacy').description('Manage the privacy requirements a destination must satisfy to serve this router (retention, training use, region)');

  cmd.command('show <router>')
    .description('Show the privacy requirements in force and which destinations are eligible')
    .option('--json', 'Output the diagnostics as JSON')
    .addHelpText('after', `
Examples:
  routerly router privacy show my-api
  routerly router privacy show my-api --json
`)
    .action(async (nameOrId: string, opts: { json?: boolean }) => {
      try {
        const router = await resolveRouter(nameOrId);
        const diagnostics = await api<RouterPrivacyDiagnostics>('GET', `/api/routers/${encodeURIComponent(router.id)}/privacy`);
        if (opts.json) {
          console.log(JSON.stringify(diagnostics, null, 2));
          return;
        }
        printPrivacyDiagnostics(router.name, diagnostics);
      } catch (err) {
        cliFail(`Error: ${(err as Error).message}`);
      }
    });

  cmd.command('set <router>')
    .description("Replace the router's own privacy requirements with the ones you pass")
    .option('--zero-retention', 'Only destinations whose provider does not retain prompts')
    .option('--no-training-use', 'Only destinations whose provider does not train on prompts')
    .option('--regions <list>', 'Only destinations in these regions (comma separated codes, e.g. eu,ch)')
    .option('--verified-only', 'Ignore claims declared by the operator, accept only verified ones')
    .option('--from-file <path>', 'Start from a JSON file; the other options are applied on top')
    .option('--json', 'Output the saved router as JSON')
    .addHelpText('after', `
Examples:
  routerly router privacy set my-api --zero-retention --no-training-use
  routerly router privacy set my-api --regions eu,ch --verified-only
  routerly router privacy set my-api --from-file privacy-requirements.json
`)
    .action(async (nameOrId: string, opts: PrivacySetOpts) => {
      try {
        // Commander turns --no-training-use into `trainingUse: false`.
        const noTraining = opts.trainingUse === false;
        if (!opts.zeroRetention && !noTraining && opts.regions === undefined && !opts.verifiedOnly && !opts.fromFile) {
          cliFail('Error: nothing to set. Pass at least one option (see --help); use `router privacy clear` to remove the requirements.');
        }
        const req: Record<string, unknown> = opts.fromFile ? readPrivacyArg(`@${opts.fromFile}`, 'privacy requirements') as Record<string, unknown> : {};
        if (typeof req !== 'object' || req === null || Array.isArray(req)) cliFail('Error: the privacy requirements file must contain a JSON object.');
        if (opts.zeroRetention) req['zeroRetention'] = true;
        if (noTraining) req['noTraining'] = true;
        if (opts.verifiedOnly) req['verifiedOnly'] = true;
        if (opts.regions !== undefined) req['regions'] = opts.regions.split(',').map(r => r.trim()).filter(Boolean);

        const router = await resolveRouter(nameOrId);
        const saved = await routerWrite<RouterConfig>('PUT', router, '', privacyBody(router, req as PrivacyRequirements));
        if (opts.json) {
          console.log(JSON.stringify(saved, null, 2));
          return;
        }
        console.log(chalk.green(`✓ Privacy requirements saved for "${router.name}": ${formatRequirements(saved.privacyRequirements ?? req as PrivacyRequirements)}.`));
      } catch (err) {
        fail(err, opts.json);
      }
    });

  cmd.command('clear <router>')
    .description("Remove the router's own privacy requirements")
    .option('--json', 'Output the saved router as JSON')
    .addHelpText('after', `
Examples:
  routerly router privacy clear my-api
`)
    .action(async (nameOrId: string, opts: { json?: boolean }) => {
      try {
        const router = await resolveRouter(nameOrId);
        const saved = await routerWrite<RouterConfig>('PUT', router, '', privacyBody(router, null));
        if (opts.json) {
          console.log(JSON.stringify(saved, null, 2));
          return;
        }
        console.log(chalk.green(`✓ Privacy requirements cleared for "${router.name}".`));
      } catch (err) {
        fail(err, opts.json);
      }
    });

  return cmd;
}

// ─── compactor ───────────────────────────────────────────────────────────────

const COMPACTOR_MODES: readonly CompactorMode[] = ['never', 'if-needed', 'over-threshold', 'always'];

function collect(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

function pickPolicyId(flag: string, raw: string): CompactorPolicyId {
  if ((COMPACTOR_POLICY_IDS as readonly string[]).includes(raw)) return raw as CompactorPolicyId;
  return cliFail(`Error: ${flag} must name a compactor policy, one of: ${COMPACTOR_POLICY_IDS.join(', ')}. Got "${raw}".`);
}

interface CompactorSetOpts {
  mode?: string; target?: string; summaryModel?: string; summaryFallback?: string; contextCheck?: string;
  enable?: string[]; disable?: string[]; order?: string; keep?: string[]; json?: boolean;
}

/** Merges the `set` options onto the stored compactor (or an empty one) and validates the local part. */
function applyCompactorOptions(stored: CompactorConfig | undefined, opts: CompactorSetOpts): CompactorConfig {
  // A new block starts switched off (ROUT-926): turning it on is an explicit `compactor enable`. A stored block keeps its flag.
  const cfg: CompactorConfig = structuredClone(stored ?? { enabled: false, mode: 'never', policies: [] });
  if (opts.mode !== undefined) {
    if (!(COMPACTOR_MODES as readonly string[]).includes(opts.mode)) cliFail(`Error: --mode must be one of: ${COMPACTOR_MODES.join(', ')}.`);
    cfg.mode = opts.mode as CompactorMode;
  }
  if (opts.target !== undefined) {
    const n = Number(opts.target);
    if (!Number.isInteger(n) || n < 10 || n > 100) cliFail('Error: --target must be an integer from 10 to 100 (percent of the context window).');
    cfg.targetPercent = n;
  }
  if (opts.summaryModel !== undefined) cfg.summaryModelId = opts.summaryModel;
  if (opts.summaryFallback !== undefined) {
    // Comma-separated like `router routing update --fallback-models`; an empty string clears the reserves (ROUT-1042).
    const ids = opts.summaryFallback.split(',').map(s => s.trim()).filter(Boolean);
    if (new Set(ids).size !== ids.length) cliFail('Error: --summary-fallback lists a model twice.');
    if (cfg.summaryModelId && ids.includes(cfg.summaryModelId)) cliFail(`Error: --summary-fallback repeats the summary model "${cfg.summaryModelId}".`);
    cfg.summaryFallbackModelIds = ids;
  }
  if (opts.contextCheck !== undefined) {
    if (opts.contextCheck !== 'on' && opts.contextCheck !== 'off') cliFail('Error: --context-check must be on or off.');
    cfg.contextCheck = opts.contextCheck === 'on';
  }
  const setEnabled = (flag: string, raw: string, enabled: boolean) => {
    const id = pickPolicyId(flag, raw);
    const step = cfg.policies.find(p => p.id === id);
    if (step) step.enabled = enabled; else cfg.policies.push({ id, enabled });
  };
  for (const id of opts.enable ?? []) setEnabled('--enable', id, true);
  for (const id of opts.disable ?? []) setEnabled('--disable', id, false);
  for (const pair of opts.keep ?? []) {
    const [rawId, rawN, ...rest] = pair.split('=');
    const n = Number(rawN);
    if (rawId === undefined || rawN === undefined || rest.length || rawN.trim() === '' || !Number.isInteger(n) || n < 0) {
      cliFail(`Error: --keep entries must look like <policy>=<n> with n an integer >= 0. Got "${pair}".`);
    }
    const id = pickPolicyId('--keep', rawId);
    const step = cfg.policies.find(p => p.id === id);
    if (!step) cliFail(`Error: --keep ${id}: the policy is not in the list. Add it first with --enable ${id} (or --disable ${id}).`);
    step.keep = n;
  }
  if (opts.order !== undefined) {
    const ids = opts.order.split(',').map(s => s.trim()).filter(Boolean).map(id => pickPolicyId('--order', id));
    if (new Set(ids).size !== ids.length) cliFail('Error: --order lists a policy twice.');
    const missing = ids.find(id => !cfg.policies.some(p => p.id === id));
    if (missing) cliFail(`Error: --order ${missing}: the policy is not in the list. Add it first with --enable ${missing} (or --disable ${missing}).`);
    cfg.policies = [...ids.map(id => cfg.policies.find(p => p.id === id)!), ...cfg.policies.filter(p => !ids.includes(p.id))];
  }
  return cfg;
}

/** What a compaction does to the prompt cache on this router (ROUT-1069). Undefined while mode is `never`. */
function compactorCacheLine(cfg: CompactorConfig, inhibited: boolean): string | undefined {
  if (cfg.mode === 'never') return undefined;
  if (!inhibited) return 'rewrites allowed: a compaction drops the cached prefix (inhibit with router edit --inhibit-cache-rewrites)';
  if (cfg.mode === 'if-needed') return 'rewrites inhibited: mode if-needed already waits for the context limit';
  const percent = compactorCacheTriggerPercent(cfg);
  return `rewrites inhibited: on models with prompt cache, compacts only over ${percent}% of the context window`;
}

function printCompactor(cfg: CompactorConfig | undefined, inhibitCacheRewrites?: boolean): void {
  if (!cfg) {
    console.log('Compactor not configured (mode never, context check on)');
    return;
  }
  const label = (s: string) => chalk.gray(s.padEnd(15));
  console.log(`  ${label('State:')}${cfg.enabled ? chalk.green('on') : chalk.yellow('off (saved configuration kept, router runs without compactor)')}`);
  console.log(`  ${label('Mode:')}${cfg.mode}`);
  console.log(`  ${label('Context check:')}${cfg.contextCheck === false ? chalk.yellow('off') : 'on'}`);
  console.log(`  ${label('Target:')}${cfg.targetPercent ?? COMPACTOR_DEFAULT_TARGET_PERCENT}% of the context window`);
  const cache = compactorCacheLine(cfg, inhibitCacheRewrites === true);
  if (cache) console.log(`  ${label('Prompt cache:')}${cache}`);
  if (cfg.summaryModelId) console.log(`  ${label('Summary model:')}${cfg.summaryModelId}`);
  // 'Summary reserves:' is longer than the 15-column label slot, so the value gets two spaces to stay readable.
  if (cfg.summaryFallbackModelIds?.length) console.log(`  ${chalk.gray('Summary reserves:')}  ${cfg.summaryFallbackModelIds.join(', ')}`);
  console.log(`  ${label('Policies:')}${cfg.policies.length ? '' : chalk.gray('(none)')}`);
  cfg.policies.forEach((p, i) => {
    const state = p.enabled ? chalk.green('on ') : chalk.yellow('off');
    const keep = p.keep !== undefined ? ` keep=${p.keep}` : '';
    console.log(`    ${i + 1}. ${state} ${p.id} ${chalk.gray(`(${COMPACTOR_CATALOG[p.id].klass})`)}${keep}`);
  });
}

/** Router PUT needs the identity fields; mirrors `callConfigBody`. */
function compactorBody(router: RouterConfig, compactor: CompactorConfig | null): Record<string, unknown> {
  return { name: router.name, models: router.models, compactor };
}

/** Turns the stored compactor on or off, changing only the flag (ROUT-926). Idempotent: a block already in that state is saved again. */
async function setCompactorEnabled(nameOrId: string, enabled: boolean, opts: { json?: boolean }): Promise<void> {
  const router = await resolveRouter(nameOrId);
  if (!router.compactor) cliFail(`Error: compactor for "${router.name}" is not configured, run "routerly router compactor set ${router.name}" first.`);
  const cfg: CompactorConfig = { ...router.compactor, enabled };
  const saved = await routerWrite<RouterConfig>('PUT', router, '', compactorBody(router, cfg));
  if (opts.json) {
    console.log(JSON.stringify({ compactor: saved.compactor ?? null }, null, 2));
    return;
  }
  console.log(chalk.green(`✓ Compactor ${enabled ? 'enabled' : 'disabled'} for "${router.name}".`));
  if (enabled && (cfg.mode === 'never' || !cfg.policies.some(p => p.enabled))) {
    console.log(chalk.yellow(`  Note: mode is ${cfg.mode} or no policy is on, so nothing is compacted yet. See "routerly router compactor set ${router.name} --help".`));
  }
}

function makeCompactorCommand(): Command {
  const cmd = new Command('compactor').description('Manage context compaction: shrink the request to fit the chosen model before each attempt');

  cmd.command('show <router>')
    .description('Show the compactor configuration of a router')
    .option('--json', 'Output raw JSON')
    .addHelpText('after', `
Examples:
  routerly router compactor show my-api
  routerly router compactor show my-api --json
`)
    .action(async (nameOrId: string, opts: { json?: boolean }) => {
      try {
        const router = await resolveRouter(nameOrId);
        if (opts.json) {
          console.log(JSON.stringify({ compactor: router.compactor ?? null }, null, 2));
          return;
        }
        console.log(chalk.bold(`\nCompactor — ${router.name}`));
        printCompactor(router.compactor, router.inhibitCacheRewrites);
        console.log('');
      } catch (err) {
        cliFail(`Error: ${(err as Error).message}`);
      }
    });

  cmd.command('set <router>')
    .description('Create or modify the router compactor (only the options you pass change)')
    .option('--mode <mode>', `When to compact: ${COMPACTOR_MODES.join(', ')}`)
    .option('--target <percent>', 'Percent of the model context window to aim for (10-100, default 80)')
    .option('--summary-model <id>', 'Model used by the llm-summary policy')
    .option('--summary-fallback <ids>', 'Reserve models tried in order when the summary model fails, times out or answers nothing (comma-separated; empty string clears)')
    .option('--context-check <on|off>', 'Skip an attempt whose model cannot hold the request (default on)')
    .option('--enable <policy>', `Enable a policy, appended if absent (repeatable): ${COMPACTOR_POLICY_IDS.join(', ')}`, collect)
    .option('--disable <policy>', 'Disable a policy, kept in the list (repeatable)', collect)
    .option('--order <ids>', 'Run the listed policies first, in this order (comma-separated)')
    .option('--keep <policy=n>', 'Recent turns/results a policy leaves untouched (repeatable)', collect)
    .option('--json', 'Output the stored compactor as JSON')
    .addHelpText('after', `
Examples:
  routerly router compactor set my-api --mode if-needed --enable clear-tool-results --enable condense
  routerly router compactor set my-api --mode over-threshold --target 70 --keep clear-tool-results=5
  routerly router compactor set my-api --enable truncate-oldest --enable llm-summary --summary-model openai/gpt-4o-mini
  routerly router compactor set my-api --summary-fallback openai/gpt-4o-mini,anthropic/claude-3-5-haiku
  routerly router compactor set my-api --order condense,clear-tool-results --disable truncate-oldest
`)
    .action(async (nameOrId: string, opts: CompactorSetOpts) => {
      try {
        if (Object.entries(opts).every(([k, v]) => k === 'json' || v === undefined)) cliFail('Error: nothing to set. Pass at least one option (see --help).');
        const router = await resolveRouter(nameOrId);
        const cfg = applyCompactorOptions(router.compactor, opts);
        const saved = await routerWrite<RouterConfig>('PUT', router, '', compactorBody(router, cfg));
        if (opts.json) {
          console.log(JSON.stringify({ compactor: saved.compactor ?? null }, null, 2));
          return;
        }
        console.log(chalk.green(`✓ Compactor saved for "${router.name}" (mode ${cfg.mode}).`));
        if (!router.compactor) console.log(chalk.yellow(`  Saved off. Turn it on with: routerly router compactor enable ${router.name}`));
      } catch (err) {
        fail(err, opts.json);
      }
    });

  cmd.command('enable <router>')
    .description('Turn the saved compactor on, keeping its configuration')
    .option('--json', 'Output the stored compactor as JSON')
    .addHelpText('after', `
Examples:
  routerly router compactor enable my-api
`)
    .action(async (nameOrId: string, opts: { json?: boolean }) => {
      try {
        await setCompactorEnabled(nameOrId, true, opts);
      } catch (err) {
        fail(err, opts.json);
      }
    });

  cmd.command('disable <router>')
    .description('Turn the compactor off, keeping its configuration (the router runs without it)')
    .option('--json', 'Output the stored compactor as JSON')
    .addHelpText('after', `
Examples:
  routerly router compactor disable my-api
`)
    .action(async (nameOrId: string, opts: { json?: boolean }) => {
      try {
        await setCompactorEnabled(nameOrId, false, opts);
      } catch (err) {
        fail(err, opts.json);
      }
    });

  cmd.command('clear <router>')
    .description('Remove the compactor configuration of a router (use disable to keep it)')
    .option('--json', 'Output the result as JSON')
    .addHelpText('after', `
Examples:
  routerly router compactor clear my-api
`)
    .action(async (nameOrId: string, opts: { json?: boolean }) => {
      try {
        const router = await resolveRouter(nameOrId);
        await routerWrite<RouterConfig>('PUT', router, '', compactorBody(router, null));
        if (opts.json) {
          console.log(JSON.stringify({ compactor: null }, null, 2));
          return;
        }
        console.log(chalk.green(`✓ Compactor cleared for "${router.name}".`));
      } catch (err) {
        fail(err, opts.json);
      }
    });

  return cmd;
}


// ─── rewrite (ROUT-562) ──────────────────────────────────────────────────────

interface RewriteSetOpts {
  enable?: boolean; disable?: boolean; model?: string; fallbackModels?: string; intensity?: string; timeout?: string; maxInput?: string; maxOutput?: string;
  maxCost?: string; streamMaxChars?: string; streamTimeout?: string; json?: boolean;
}

function positiveNumber(flag: string, raw: string, integer = true): number {
  const n = Number(raw);
  if (raw.trim() === '' || !Number.isFinite(n) || n <= 0 || (integer && !Number.isInteger(n))) {
    cliFail(`Error: ${flag} must be a positive ${integer ? 'integer' : 'number'}. Got "${raw}".`);
  }
  return n;
}

/** Merges the `set` options onto the stored rewrite (or a disabled one) and validates the local part. */
function applyRewriteOptions(stored: RewriteConfig | undefined, opts: RewriteSetOpts): RewriteConfig {
  if (opts.enable && opts.disable) cliFail('Error: --enable and --disable cannot be used together.');
  const cfg: RewriteConfig = structuredClone(stored ?? { enabled: false });
  if (opts.enable) cfg.enabled = true;
  if (opts.disable) cfg.enabled = false;
  if (opts.model !== undefined) cfg.modelId = opts.model;
  if (opts.fallbackModels !== undefined) {
    const ids = opts.fallbackModels.split(',').map(x => x.trim()).filter(Boolean);
    if (ids.length) cfg.fallbackModelIds = ids; else delete cfg.fallbackModelIds;
    if (new Set(ids).size !== ids.length || (cfg.modelId && ids.includes(cfg.modelId))) cliFail('Error: --fallback-models must not repeat a model or the main model.');
  }
  if (opts.intensity !== undefined) {
    if (!(REWRITE_INTENSITIES as readonly string[]).includes(opts.intensity)) cliFail(`Error: --intensity must be one of: ${REWRITE_INTENSITIES.join(', ')}.`);
    cfg.intensity = opts.intensity as RewriteIntensity;
  }
  if (opts.timeout !== undefined) cfg.timeoutMs = positiveNumber('--timeout', opts.timeout);
  if (opts.maxInput !== undefined) cfg.maxInputChars = positiveNumber('--max-input', opts.maxInput);
  if (opts.maxOutput !== undefined) cfg.maxOutputChars = positiveNumber('--max-output', opts.maxOutput);
  if (opts.maxCost !== undefined) cfg.maxExtraCostUsd = positiveNumber('--max-cost', opts.maxCost, false);
  if (opts.streamMaxChars !== undefined) cfg.streamBufferMaxChars = positiveNumber('--stream-max-chars', opts.streamMaxChars);
  if (opts.streamTimeout !== undefined) cfg.streamBufferTimeoutMs = positiveNumber('--stream-timeout', opts.streamTimeout);
  if (cfg.enabled && !cfg.modelId) cliFail('Error: --model is required to enable the rewrite.');
  return cfg;
}

function printRewrite(cfg: RewriteConfig | undefined): void {
  if (!cfg) {
    console.log('Rewrite not configured (off: no extra call, the response is untouched)');
    return;
  }
  const label = (s: string) => chalk.gray(s.padEnd(20));
  const d = REWRITE_DEFAULTS;
  console.log(`  ${label('State:')}${cfg.enabled ? chalk.green('on') : chalk.yellow('off')}`);
  console.log(`  ${label('Backend:')}${cfg.backend ?? d.backend}`);
  console.log(`  ${label('Model:')}${cfg.modelId ?? chalk.gray('(none)')}`);
  console.log(`  ${label('Fallback models:')}${cfg.fallbackModelIds?.length ? cfg.fallbackModelIds.join(' > ') : chalk.gray('(none)')}`);
  console.log(`  ${label('Intensity:')}${cfg.intensity ?? d.intensity}`);
  console.log(`  ${label('Timeout:')}${cfg.timeoutMs ?? d.timeoutMs} ms`);
  console.log(`  ${label('Max input:')}${cfg.maxInputChars ?? d.maxInputChars} chars`);
  console.log(`  ${label('Max output:')}${cfg.maxOutputChars ?? d.maxOutputChars} chars`);
  console.log(`  ${label('Extra cost cap:')}${cfg.maxExtraCostUsd !== undefined ? `$${cfg.maxExtraCostUsd} per rewrite` : 'none'}`);
  console.log(`  ${label('Stream buffer:')}${cfg.streamBufferMaxChars ?? d.streamBufferMaxChars} chars, ${cfg.streamBufferTimeoutMs ?? d.streamBufferTimeoutMs} ms`);
}

/** Router PUT needs the identity fields; mirrors `compactorBody`. */
function rewriteBody(router: RouterConfig, rewrite: RewriteConfig | null): Record<string, unknown> {
  return { name: router.name, models: router.models, rewrite };
}

function makeRewriteCommand(): Command {
  const cmd = new Command('rewrite').description('Rewrite the final text answer with a model that adds no watermark (off by default; never proves a watermark is gone)');

  cmd.command('show <router>')
    .description('Show the rewrite configuration of a router')
    .option('--json', 'Output as JSON')
    .addHelpText('after', `
Examples:
  routerly router rewrite show my-api
  routerly router rewrite show my-api --json
`)
    .action(async (nameOrId: string, opts: { json?: boolean }) => {
      try {
        const router = await resolveRouter(nameOrId);
        if (opts.json) {
          console.log(JSON.stringify({ rewrite: router.rewrite ?? null }, null, 2));
          return;
        }
        console.log(chalk.bold(`\nRewrite — ${router.name}`));
        printRewrite(router.rewrite);
      } catch (err) {
        cliFail(`Error: ${(err as Error).message}`);
      }
    });

  cmd.command('set <router>')
    .description('Create or modify the router rewrite (only the options you pass change)')
    .option('--enable', 'Turn the rewrite on (needs --model)')
    .option('--disable', 'Turn the rewrite off, the configuration is kept')
    .option('--model <id>', 'Chat model that rewrites: a local/Ollama or OpenAI-compatible model whose serving adds no watermark')
    .option('--fallback-models <ids>', 'Comma-separated reserve models, tried in order when the main one fails (empty string clears)')
    .option('--intensity <level>', `How far the text may move: ${REWRITE_INTENSITIES.join(', ')} (default light)`)
    .option('--timeout <ms>', 'Time allowed to the model call (default 30000)')
    .option('--max-input <chars>', 'Longer answers are not rewritten (default 20000)')
    .option('--max-output <chars>', 'A longer rewrite is discarded (default 30000)')
    .option('--max-cost <usd>', 'Ceiling on the extra cost of one rewrite, USD')
    .option('--stream-max-chars <chars>', 'Streaming: characters held before the rewrite (default 20000)')
    .option('--stream-timeout <ms>', 'Streaming: time allowed to collect the stream (default 60000)')
    .option('--json', 'Output the stored rewrite as JSON')
    .addHelpText('after', `
Examples:
  routerly router rewrite set my-api --enable --model ollama/llama3 --intensity light
  routerly router rewrite set my-api --max-cost 0.01 --timeout 20000
  routerly router rewrite set my-api --disable
`)
    .action(async (nameOrId: string, opts: RewriteSetOpts) => {
      try {
        if (Object.entries(opts).every(([k, v]) => k === 'json' || v === undefined)) cliFail('Error: nothing to set. Pass at least one option (see --help).');
        const router = await resolveRouter(nameOrId);
        const cfg = applyRewriteOptions(router.rewrite, opts);
        const saved = await routerWrite<RouterConfig>('PUT', router, '', rewriteBody(router, cfg));
        if (opts.json) {
          console.log(JSON.stringify({ rewrite: saved.rewrite ?? null }, null, 2));
          return;
        }
        console.log(chalk.green(`✓ Rewrite saved for "${router.name}" (${cfg.enabled ? 'on' : 'off'}).`));
      } catch (err) {
        fail(err, opts.json);
      }
    });

  cmd.command('clear <router>')
    .description('Remove the rewrite configuration of a router')
    .option('--json', 'Output the result as JSON')
    .addHelpText('after', `
Examples:
  routerly router rewrite clear my-api
`)
    .action(async (nameOrId: string, opts: { json?: boolean }) => {
      try {
        const router = await resolveRouter(nameOrId);
        await routerWrite<RouterConfig>('PUT', router, '', rewriteBody(router, null));
        if (opts.json) {
          console.log(JSON.stringify({ rewrite: null }, null, 2));
          return;
        }
        console.log(chalk.green(`✓ Rewrite cleared for "${router.name}".`));
      } catch (err) {
        fail(err, opts.json);
      }
    });

  return cmd;
}


/** A flag with its `--no-` twin is a contradiction, not "last one wins" (`--quota-priority` and `--no-quota-priority`). */
/** The router's hourly token alert on quota models (ROUT-1062), in words. */
function quotaAlertText(alert: RouterConfig['quotaConsumptionAlert']): string {
  if (!alert) return 'none';
  const threshold = `${alert.tokensPerHour.toLocaleString()} tokens per hour`;
  return alert.enabled === true ? `on, notifies over ${threshold}` : `off (threshold ${threshold})`;
}

/** ROUT-1220: `--auxiliary-requests off|client|models` plus repeatable `--auxiliary-model`; `null` = off (removes the setting on the server). */
function auxiliaryRequestsBody(opts: { auxiliaryRequests?: string; auxiliaryModel?: string[] }): Record<string, unknown> | null | undefined {
  const models = opts.auxiliaryModel ?? [];
  const mode = opts.auxiliaryRequests;
  if (mode === undefined) {
    if (models.length) throw new Error('--auxiliary-model needs --auxiliary-requests models.');
    return undefined;
  }
  if (mode !== 'off' && mode !== 'client' && mode !== 'models') throw new Error(`Invalid --auxiliary-requests "${mode}": use off, client or models.`);
  if (mode !== 'models' && models.length) throw new Error('--auxiliary-model is only used with --auxiliary-requests models.');
  if (mode === 'off') return null;
  if (mode === 'client') return { enabled: true, serveWith: 'client-model' };
  if (!models.length) throw new Error('--auxiliary-requests models needs at least one --auxiliary-model <id> (the first is tried first, the others are reserves).');
  return { enabled: true, serveWith: 'models', modelIds: models };
}

/** The `router show` line for the auxiliary requests setting. */
/** `router edit --reasoning-output` value: standard | hide, or default to remove the setting (null on the wire). */
function reasoningOutputBody(value: string | undefined): 'standard' | 'hide' | null | undefined {
  if (value === undefined) return undefined;
  if (value === 'default') return null;
  if (value === 'standard' || value === 'hide') return value;
  throw new Error(`Invalid --reasoning-output "${value}": use standard, hide or default. Nothing was changed.`);
}

function reasoningOutputText(value: RouterConfig['reasoningOutput']): string {
  if (value === 'standard') return "standard (the model's reasoning goes back in each endpoint's standard field)";
  if (value === 'hide') return 'hide (the reasoning is kept out of chat answers; the trace keeps it)';
  return "default (the provider's answer goes out as is; set with router edit --reasoning-output)";
}

function auxiliaryRequestsText(cfg: RouterConfig['auxiliaryRequests']): string {
  if (!cfg?.enabled) return 'off (nothing is decided for them; change with router edit --auxiliary-requests)';
  if (cfg.serveWith === 'models') return `dedicated models: ${(cfg.modelIds ?? []).join(' > ')}`;
  return 'served with the model the client asked for';
}


/**
 * `quotaConsumptionAlert` to send for the alert flags, merged with the saved one; undefined = no flag given,
 * null = nothing to keep. Enabling without a threshold, given or saved, is an error.
 */
function quotaAlertBody(
  flags: { quotaAlert?: boolean; quotaAlertTokens?: string },
  saved?: RouterConfig['quotaConsumptionAlert'],
): { tokensPerHour: number; enabled: boolean } | null | undefined {
  if (flags.quotaAlert === undefined && flags.quotaAlertTokens === undefined) return undefined;
  let tokensPerHour = saved?.tokensPerHour;
  if (flags.quotaAlertTokens !== undefined) {
    tokensPerHour = Number(flags.quotaAlertTokens);
    if (!Number.isInteger(tokensPerHour) || tokensPerHour < 1) throw new Error('--quota-alert-tokens must be a whole number of at least 1.');
  }
  if (tokensPerHour === undefined) {
    if (flags.quotaAlert) throw new Error('--quota-alert needs a threshold: add --quota-alert-tokens <n>.');
    return null;
  }
  return { tokensPerHour, enabled: flags.quotaAlert ?? saved?.enabled === true };
}

type AlertFlag = number | 'off' | undefined;
type UsageAlertFlags = { alertQuotaTokensPerHour?: string; alertCacheWritesPerMessage?: string };

/** `<n|off>` of a consumption alert flag (ROUT-1275), checked before any call. */
function alertFlag(flag: string, value: string | undefined): AlertFlag {
  if (value === undefined) return undefined;
  const v = value.trim();
  if (v.toLowerCase() === 'off') return 'off';
  const n = Number(v);
  if (!/^\d+$/.test(v) || !Number.isSafeInteger(n) || n < 1) throw new Error(`${flag} must be a whole number of at least 1, or off.`);
  return n;
}

function parseUsageAlertFlags(opts: UsageAlertFlags): { quotaRate: AlertFlag; cacheWrites: AlertFlag } {
  return {
    quotaRate: alertFlag('--alert-quota-tokens-per-hour', opts.alertQuotaTokensPerHour),
    cacheWrites: alertFlag('--alert-cache-writes-per-message', opts.alertCacheWritesPerMessage),
  };
}

/**
 * `usageAlerts` to send for the flags, merged with the saved alerts; undefined = no flag given. A number turns the
 * alert on with that threshold; `off` turns it off keeping the saved threshold (no saved one: no alert).
 */
function usageAlertsBody(flags: ReturnType<typeof parseUsageAlertFlags>, saved: UsageAlertsConfig = {}): UsageAlertsConfig | undefined {
  if (flags.quotaRate === undefined && flags.cacheWrites === undefined) return undefined;
  const out: UsageAlertsConfig = {};
  const q = flags.quotaRate, sq = saved.quotaRate;
  if (typeof q === 'number') out.quotaRate = { enabled: true, maxTokensPerHour: q };
  else if (sq) out.quotaRate = { enabled: q === 'off' ? false : sq.enabled === true, maxTokensPerHour: sq.maxTokensPerHour };
  const c = flags.cacheWrites, sc = saved.cacheWrites;
  if (typeof c === 'number') out.cacheWrites = { enabled: true, maxTokensPerMessage: c };
  else if (sc) out.cacheWrites = { enabled: c === 'off' ? false : sc.enabled === true, maxTokensPerMessage: sc.maxTokensPerMessage };
  return out;
}

/** The `router show` line of the consumption alerts (ROUT-1275). */
function usageAlertsText(a: UsageAlertsConfig | undefined): string {
  const parts = [
    ...(a?.quotaRate ? [`quota per hour > ${a.quotaRate.maxTokensPerHour.toLocaleString()} tokens (${a.quotaRate.enabled === true ? 'on' : 'off'})`] : []),
    ...(a?.cacheWrites ? [`cache writes per message > ${a.cacheWrites.maxTokensPerMessage.toLocaleString()} tokens (${a.cacheWrites.enabled === true ? 'on' : 'off'})`] : []),
  ];
  return parts.length ? parts.join(' · ') : 'none';
}

const FORWARD_UNREADABLE_HELP = 'With security on, forward unread what the checks cannot read: paths that are not another address of a readable format, inputs of token numbers only, previous_response_id on compaction, unreadable answer types (kinds router and passthrough); does not change /passthrough/<slug>';

function rejectBothFlags(command: Command, on: string, off: string): void {
  let root = command;
  while (root.parent) root = root.parent;
  const args = (root as unknown as { rawArgs?: string[] }).rawArgs ?? [];
  if (args.includes(on) && args.includes(off)) {
    console.error(chalk.red(`${on} and ${off} cannot be used together.`));
    process.exit(1);
  }
}

/** What the cache inhibitions hold back, computed by the service (ROUT-1070). A failed read never fails `router show`. */
async function readCacheSettings(routerId: string): Promise<{ settings?: RouterCacheSettings; error?: string }> {
  try {
    const settings = await api<RouterCacheSettings>('GET', `/api/routers/${encodeURIComponent(routerId)}/cache-settings`);
    return Array.isArray(settings?.models) ? { settings } : { error: 'unexpected answer from the server' };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

function printCacheInhibitions(router: RouterConfig, { settings, error }: { settings?: RouterCacheSettings; error?: string }): void {
  const line = (label: string, text: string) => console.log(chalk.gray(`  ${label}: `) + text);
  const kind = router.kind ?? 'router';
  line('Inhibit cache rewrites', router.inhibitCacheRewrites === true
    ? 'on (optimizers and compactor keep the cached prefix as sent; lift with router edit --no-inhibit-cache-rewrites)'
    : 'off (a cached prefix may be rewritten; inhibit with router edit --inhibit-cache-rewrites)');
  const ceiling = router.inhibitCostlierModels === true;
  line('Inhibit costlier models', kind !== 'router'
    ? `${ceiling ? 'on' : 'off'} (no effect on a router of kind ${kind})`
    : ceiling
      ? 'on (the requested model is a price ceiling; lift with router edit --no-inhibit-costlier-models)'
      : 'off (a costlier model may be served; inhibit with router edit --inhibit-costlier-models)');
  line('Cache risk', 'rewriting a cached prefix makes the provider write the whole context again, at 1.25x the input price');
  if (!settings) return line('Cache details unavailable', error ?? 'unknown error');
  if (settings.models.length) {
    const unknown = settings.models.filter((m) => m.hasPromptCache === null).length;
    line('Models with prompt cache', `${settings.models.filter((m) => m.hasPromptCache === true).length} of ${settings.models.length}${unknown ? `, ${unknown} not configured` : ''}`);
  }
  for (const step of settings.optimizers?.steps ?? []) {
    if (step.skipped) line('Skipped to keep the cache', `${step.id} (optimizer step)`);
  }
  if (settings.compactor?.waitsForLimit) {
    line('Compactor held back for the cache', `runs only over ${settings.compactor.triggerPercent}% of the context window on models with prompt cache`);
  }
}

export function makeRouterCommand(): Command {
  const cmd = new Command('router').description('Manage Routerly routers');

  // ── router list ─────────────────────────────────────────────────────────────
  cmd.command('list')
    .description('List all routers')
    .option('--json', 'Output raw JSON')
    .addHelpText('after', `
Examples:
  routerly router list
  routerly router list --json
`)
    .action(async (opts: { json?: boolean }) => {
      try {
        const routers = await api<RouterConfig[]>('GET', '/api/routers');
        if (opts.json) {
          console.log(JSON.stringify(routers, null, 2));
          return;
        }
        if (routers.length === 0) {
          console.log(chalk.yellow('No routers yet. Use `routerly router create` to create one.'));
          return;
        }
        const table = new Table({
          head: ['ID', 'Name', 'Slug', 'Models', 'Tokens', 'Members', 'Timeout'].map(h => chalk.cyan(h)),
        });
        for (const p of routers) {
          table.push([
            chalk.gray(p.id.slice(0, 8) + '…'),
            p.name,
            p.slug ?? chalk.gray('—'),
            p.models.length,
            (p.tokens ?? []).length,
            (p.members ?? []).length,
            formatTimeout(p.timeoutMs),
          ]);
        }
        console.log(table.toString());
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  // ── router show ─────────────────────────────────────────────────────────────
  cmd.command('show <router>')
    .description('Show full details of a router')
    .option('--json', 'Output raw JSON')
    .addHelpText('after', `
Examples:
  routerly router show my-api
  routerly router show a1b2c3d4-e5f6-7890-abcd-ef1234567890
  routerly router show my-api --json
`)
    .action(async (nameOrId: string, opts: { json?: boolean }) => {
      try {
        const router = await resolveRouter(nameOrId);
        if (opts.json) {
          const { settings } = await readCacheSettings(router.id);
          console.log(JSON.stringify({ ...router, ...(settings ? { cacheSettings: settings } : {}) }, null, 2));
          return;
        }
        const { users, readable } = await listUsersOrNone();

        console.log(chalk.bold(`\n── ${router.name} ──────────────────────────────────`));
        console.log(chalk.gray(`  ID:      `) + router.id);
        console.log(chalk.gray(`  Kind:    `) + (router.kind ?? 'router'));
        if (router.slug) {
          console.log(chalk.gray(`  Slug:    `) + router.slug);
        }
        console.log(chalk.gray(`  Timeout: `) + formatTimeout(router.timeoutMs));
        const slowWarn = localTimeoutWarning(router.timeoutMs, router.models);
        if (slowWarn) console.log(chalk.yellow(`  ${slowWarn}`));
        console.log(chalk.gray(`  Traces:  `) + (router.traceContent ? 'metadata + content' : 'metadata only'));
        console.log(chalk.gray(`  Moderation fallback: `) + (router.moderationFallback ? 'on' : 'off'));
        console.log(chalk.gray(`  Quota priority: `) + (router.quotaPriority ? 'yes (keeps using quota-based models below the reserve of the quota-reserve policy)' : 'no'));
        console.log(chalk.gray(`  Quota last resort: `) + (router.quotaLastResort === true ? 'yes (quota-based models go after the others, unless the request names one)' : 'no (quota-based models are ranked like the others)'));
        if ((router.kind ?? 'router') === 'router') {
          console.log(chalk.gray(`  Quota token alert: `) + quotaAlertText(router.quotaConsumptionAlert));
          console.log(chalk.gray(`  Consumption alerts: `) + usageAlertsText(router.usageAlerts));
        }
        console.log(chalk.gray(`  Optimizers: `) + (router.optimizersEnabled === true ? 'on' : 'off (no optimizer runs; change with router edit --optimizers)'));
        console.log(chalk.gray(`  Security:   `) + (router.securityEnabled === true ? 'on' : 'off (no guardrail or PII runs; change with router edit --security)'));
        if (router.kind !== 'orchestrator') {
          console.log(chalk.gray(`  Forward unreadable requests: `) + (router.forwardUnreadableRequests === true ? 'yes (with security on, what it cannot read goes out unread)' : 'no (with security on, what it cannot read is refused)'));
        }
        // ROUT-1075: only a router of kind router picks a model per request; the other kinds have nothing to keep.
        if ((router.kind ?? 'router') === 'router') {
          console.log(chalk.gray(`  Same model during tool use: `) + (router.keepModelInToolLoop ? 'on (every tool step of a task goes to the same model, on all protocols)' : 'off (every tool step is routed again)'));
        }
        console.log(chalk.gray(`  Reasoning output: `) + reasoningOutputText(router.reasoningOutput));
        if ((router.kind ?? 'router') === 'router') {
          console.log(chalk.gray(`  Auxiliary requests: `) + auxiliaryRequestsText(router.auxiliaryRequests));
        }
        printCacheInhibitions(router, await readCacheSettings(router.id));
        console.log(chalk.gray(`  Notify:  `) + (router.notifications?.channels.length ? router.notifications.channels.join(', ') : chalk.gray('(global channels only)')));

        // Routing
        console.log(chalk.bold('\n  Routing'));
        console.log(chalk.gray(`    Auto-routing:    `) + (router.autoRouting ? chalk.green('enabled') : chalk.yellow('disabled')));
        console.log(chalk.gray(`    Routing model:   `) + (router.routingModelId ?? chalk.gray('(not set)')));
        const fallbacks = router.fallbackRoutingModelIds ?? [];
        console.log(chalk.gray(`    Fallback models: `) + (fallbacks.length ? fallbacks.join(', ') : chalk.gray('(none)')));
        const eff = effectiveOf(router);
        printProfileLines(eff, '    ');
        console.log(chalk.gray(`    Policies${eff.policiesSource === 'profile' ? ' (from the routing profile)' : ' (from the router)'}:`));
        if (eff.policies.length === 0) console.log(chalk.gray('      (none)'));
        for (const l of policyLines(eff.policies)) console.log(`      - ${l}`);
        console.log(chalk.gray(`    Ranking:         `) + eff.rankingAlgorithm);
        if (eff.rankingAlgorithm === 'decision-model') console.log(chalk.gray(`    Decision model:  `) + rankingDecisionText(eff.rankingDecision));
        printRoutingWarnings(router.routingWarnings, 'stdout', '    ');

        await printSecurityPipeline(router.id);

        // Models
        console.log(chalk.bold('\n  Target models'));
        if (router.models.length === 0) {
          console.log(chalk.gray('    (none)'));
        } else {
          const known = await modelsById();
          router.models.forEach((m, i) => {
            const prompt = m.prompt ? chalk.gray(` — "${m.prompt.slice(0, 50)}${m.prompt.length > 50 ? '…' : ''}"`) : '';
            const inst = known.get(m.modelId);
            const flag = inst && !isModelRoutable(inst) ? chalk.yellow(` [${modelStatusText(inst)}]`) : '';
            console.log(`    ${i + 1}. ${m.modelId}${flag}${prompt}`);
          });
        }

        // Candidates (orchestrator only)
        if ((router.kind ?? 'router') === 'orchestrator') {
          console.log(chalk.bold('\n  Candidates'));
          const candidates = (router.candidates ?? []) as unknown as OrchestratorCandidateWire[];
          if (candidates.length === 0) {
            console.log(chalk.gray('    (none)'));
          } else {
            candidates.forEach((c, i) => {
              console.log(`    ${i + 1}. ${c.name}`);
            });
          }
        }

        // Tokens
        console.log(chalk.bold('\n  Tokens'));
        const tokens = router.tokens ?? [];
        if (tokens.length === 0) {
          console.log(chalk.gray('    (none)'));
        } else {
          for (const t of tokens) {
            const labels = t.labels?.length ? chalk.gray(` [${t.labels.join(', ')}]`) : '';
            const limits = t.models?.length ? chalk.gray(` (${t.models.length} model override(s))`) : '';
            const lastUsed = chalk.gray(t.lastUsedAt ? ` · last used ${new Date(t.lastUsedAt).toLocaleDateString('it-IT')}` : ' · never used');
            console.log(`    • ${t.tokenSnippet}… — ${new Date(t.createdAt).toLocaleDateString('it-IT')}${lastUsed}${labels}${limits}`);
          }
        }

        // Members
        console.log(chalk.bold('\n  Members'));
        const members = router.members ?? [];
        if (members.length === 0) {
          console.log(chalk.gray('    (none)'));
        } else {
          for (const m of members) {
            const email = userLabel(m.userId, users);
            console.log(`    • ${email} — ${m.role}`);
          }
          if (!readable) console.log(chalk.gray(EMAILS_NOT_READABLE));
        }
        console.log('');
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  // ── router create ───────────────────────────────────────────────────────────
  cmd.command('create')
    .description('Create a new router')
    .addHelpText('after', `
Examples:
  # Minimal router
  routerly router create --name "My API"

  # With a custom TTFT timeout
  routerly router create --name "Production" --timeout 5000

  # No TTFT timeout: wait as long as the provider takes
  routerly router create --name "Batch jobs" --timeout 0

  # With auto-routing enabled and a routing model
  routerly router create --name "Smart API" --routing-model ollama/qwen3.5:9b --auto-routing

  # Keep the prompt cache and never serve a model costlier than the requested one
  routerly router create --name "Coding" --inhibit-cache-rewrites --inhibit-costlier-models

  # Serve the auxiliary requests (titles, summaries) with a cheap dedicated model and one reserve
  routerly router create --name "Coding" --auxiliary-requests models --auxiliary-model openai/gpt-5-mini --auxiliary-model ollama/qwen3:8b

  # A passthrough router: forwards the client's own credential unchanged
  routerly router create --name "My OpenAI" --kind passthrough
  # Note: budgets/limits do not apply to a passthrough router (cost is unknown for that traffic)

  # An orchestrator, routing to two candidate routers in priority order (first = highest priority)
  routerly router create --name "Global" --kind orchestrator --candidate <router-id-1> --candidate <router-id-2>

  # An orchestrator candidate with a usage limit
  routerly router create --name "Global" --kind orchestrator \\
    --candidate <router-id-1> --candidate <router-id-2> \\
    --candidate-limit <router-id-1>:cost:period:daily:50

Candidate limit spec format (repeatable, requires a matching --candidate):
  <router-id>:<metric>:period:<period>:<value>
  <router-id>:<metric>:rolling:<amount>:<unit>:<value>

Metrics:  cost | calls | input_tokens | output_tokens | total_tokens
Periods:  hourly | daily | weekly | monthly | yearly
Units:    second | minute | hour | day | week | month
`)
    .requiredOption('--name <name>', 'Router name')
    .option('--timeout <ms>', `TTFT timeout per model attempt in milliseconds (default: ${DEFAULT_ROUTER_TIMEOUT_MS}). Aborts if the first chunk (streaming) or the full response (non-streaming) does not arrive in time; 0 disables it.`)
    .option('--routing-model <id>', 'Model ID for routing decisions')
    .option('--auto-routing', 'Enable auto-routing (default: true)')
    .option('--no-auto-routing', 'Disable auto-routing')
    .option('--kind <kind>', 'Router kind: router | orchestrator | passthrough (default: router). Budgets/limits do not apply to passthrough.')
    .option('--quota-priority', 'Priority router for the quota-reserve policy: keeps using a quota-based model below the reserve threshold (kind router only)')
    .option('--no-quota-priority', 'Not a priority router (default)')
    .option('--quota-last-resort', 'Quota-based models (subscriptions, declared quota windows) go after the other models (default on new routers, kind router only)')
    .option('--no-quota-last-resort', 'Quota-based models are ranked like the others')
    .option('--forward-unreadable', FORWARD_UNREADABLE_HELP)
    .option('--no-forward-unreadable', 'With security on, refuse what the checks cannot read (default)')
    .option('--quota-alert', 'Notify when the tokens of one hour on quota models exceed the threshold (off by default, needs --quota-alert-tokens, kind router only)')
    .option('--no-quota-alert', 'No quota token alert (default)')
    .option('--quota-alert-tokens <n>', 'Threshold of the quota token alert: input + output tokens of one UTC hour')
    .option('--alert-quota-tokens-per-hour <n|off>', 'Consumption alert: notify when the weighted quota tokens of the last 60 minutes exceed n; off turns it off keeping the threshold (kind router only)')
    .option('--alert-cache-writes-per-message <n|off>', 'Consumption alert: notify when the cache write tokens per message of the last 60 minutes exceed n (judged from 5 requests with cache writes); off turns it off keeping the threshold (kind router only)')
    // ROUT-1070: declared positive first, so an untouched flag stays undefined. Cache rewrites need optimizers:manage on the server.
    .option('--inhibit-cache-rewrites', 'Inhibit cache rewrites: optimizers and compactor keep the cached part of a conversation as sent; rewriting it costs 1.25x the input price on the whole context (needs the optimizers permission)')
    .option('--no-inhibit-cache-rewrites', 'Let the optimizers and the compactor rewrite a cached prefix (default; needs the optimizers permission)')
    .option('--inhibit-costlier-models', 'Inhibit costlier models: never serve a model more expensive than the one the client asked for (kind router only)')
    .option('--no-inhibit-costlier-models', 'Let this router serve a model more expensive than the one the client asked for (default)')
    .option('--auxiliary-requests <mode>', 'Who serves the auxiliary requests of a client (title, summary...): off (default) | client (the model the client asked for) | models (dedicated models, see --auxiliary-model; kind router only)')
    .option('--auxiliary-model <id>', 'Dedicated model for the auxiliary requests (repeatable, with --auxiliary-requests models; the first is tried first, the others are reserves)', (v, acc: string[]) => { acc.push(v); return acc; }, [] as string[])
    .option('--candidate <routerId>', 'Candidate router for an orchestrator (repeatable); order of repetition sets priority', (v, acc: string[]) => { acc.push(v); return acc; }, [] as string[])
    .option('--candidate-limit <spec>', 'Usage limit for a candidate router (repeatable); see below for spec format', (v, acc: string[]) => { acc.push(v); return acc; }, [] as string[])
    .action(async (opts: { name: string; timeout?: string; routingModel?: string; autoRouting?: boolean; quotaPriority?: boolean; quotaLastResort?: boolean; quotaAlert?: boolean; quotaAlertTokens?: string; alertQuotaTokensPerHour?: string; alertCacheWritesPerMessage?: string; kind?: string; inhibitCacheRewrites?: boolean; inhibitCostlierModels?: boolean; auxiliaryRequests?: string; auxiliaryModel?: string[]; forwardUnreadable?: boolean; candidate: string[]; candidateLimit: string[] }, command: Command) => {
      try {
        rejectBothFlags(command, '--forward-unreadable', '--no-forward-unreadable');
        rejectBothFlags(command, '--quota-priority', '--no-quota-priority');
        rejectBothFlags(command, '--quota-last-resort', '--no-quota-last-resort');
        rejectBothFlags(command, '--quota-alert', '--no-quota-alert');
        rejectBothFlags(command, '--inhibit-cache-rewrites', '--no-inhibit-cache-rewrites');
        rejectBothFlags(command, '--inhibit-costlier-models', '--no-inhibit-costlier-models');
        const body: Record<string, unknown> = {
          name: opts.name,
          timeoutMs: opts.timeout !== undefined ? parseTimeoutOption(opts.timeout) : DEFAULT_ROUTER_TIMEOUT_MS,
          autoRouting: opts.autoRouting !== undefined ? opts.autoRouting : true,
          models: [],
        };
        if (opts.routingModel) body.routingModelId = opts.routingModel;
        if (opts.quotaPriority !== undefined) body.quotaPriority = opts.quotaPriority;
        if (opts.quotaLastResort !== undefined) body.quotaLastResort = opts.quotaLastResort;
        if (opts.forwardUnreadable !== undefined) body.forwardUnreadableRequests = opts.forwardUnreadable;
        if (opts.inhibitCacheRewrites !== undefined) body.inhibitCacheRewrites = opts.inhibitCacheRewrites;
        if (opts.inhibitCostlierModels !== undefined) body.inhibitCostlierModels = opts.inhibitCostlierModels;
        if (opts.kind !== undefined) body.kind = parseKindOption(opts.kind);
        const auxiliaryRequests = auxiliaryRequestsBody(opts);
        if (auxiliaryRequests) {
          if ((body.kind ?? 'router') !== 'router') throw new Error('Auxiliary requests apply to routers of kind router only.');
          body.auxiliaryRequests = auxiliaryRequests;
        }
        const quotaAlert = quotaAlertBody(opts);
        if (quotaAlert) {
          if ((body.kind ?? 'router') !== 'router') throw new Error('The quota token alert applies to routers of kind router only.');
          body.quotaConsumptionAlert = quotaAlert;
        }
        const usageAlerts = usageAlertsBody(parseUsageAlertFlags(opts));
        if (usageAlerts) {
          if ((body.kind ?? 'router') !== 'router') throw new Error('Consumption alerts apply to routers of kind router only.');
          if (usageAlerts.quotaRate || usageAlerts.cacheWrites) body.usageAlerts = usageAlerts;
        }
        if (opts.candidate.length) body.candidates = opts.candidate.map(parseCandidateSpec);
        if (opts.candidateLimit.length) {
          if (!body.candidates) {
            console.error(chalk.red('--candidate-limit requires at least one --candidate.'));
            process.exit(1);
          }
          applyCandidateLimits(body.candidates as { routerId: string; limits?: Limit[] }[], opts.candidateLimit);
        }

        const router = await api<RouterConfig & { token: string }>('POST', '/api/routers', body);

        printRoutingWarnings(router?.routingWarnings, 'stderr');
        console.log(chalk.green(`✓ Router "${opts.name}" created.`));
        // A new router has security off: the authorisation acts only once it is on.
        if (opts.forwardUnreadable === true) warnIfFeatureOff({ name: opts.name }, 'security');
        console.log(chalk.gray(`  ID: ${router.id}`));
        if ((router.kind ?? 'router') !== 'router') {
          console.log(chalk.gray(`  Kind: ${router.kind}`));
        }
        if (router.slug) {
          console.log(chalk.gray(`  Slug: ${router.slug}`));
        }
        if (router.candidates?.length) {
          const candidates = router.candidates as unknown as OrchestratorCandidateWire[];
          console.log(chalk.gray(`  Candidates (priority order): ${candidates.map(c => c.name).join(', ')}`));
        }
        if (router.token) {
          console.log(chalk.bold('\nRouter token (save this — shown only once):'));
          console.log(chalk.yellow(router.token));
        }
        if ((router.kind ?? 'router') === 'router' && isLowTimeoutMs(body.timeoutMs as number)) {
          console.log(chalk.yellow(`Note: with a local model (ollama/custom), ${LOW_TIMEOUT_ADVICE}`));
        }
        console.log(chalk.gray(`\nNext steps:`));
        console.log(chalk.gray(`  Add models:   routerly router model add "${opts.name}" <model-id>`));
        console.log(chalk.gray(`  Set routing:  routerly router routing update "${opts.name}" --routing-model <id>`));
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          console.error(chalk.red(err.message));
        } else if (!(err instanceof ApiError)) {
          console.error(chalk.red(`Error: ${(err as Error).message}`));
        } else {
          console.error(chalk.red(`Error: ${err.message}`));
        }
        process.exit(1);
      }
    });

  // ── router clone (ROUT-1343) ────────────────────────────────────────────────
  cmd.command('clone <router>')
    .description('Copy a router (any kind) through the service; the copy gets a new token shown once')
    .addHelpText('after', `
Examples:
  routerly router clone my-api
  routerly router clone my-api --name "My API v2"
  routerly router clone my-api --json

Spend groups and token limits are not copied. A passthrough router without a real model gets no token.
`)
    .option('--name <name>', 'Name of the copy (default: "<name> copy", numbered when taken)')
    .option('--json', 'Print the copy (and its token, once) as JSON')
    .action(async (nameOrId: string, opts: { name?: string; json?: boolean }) => {
      try {
        const source = await resolveRouter(nameOrId);
        const body: Record<string, unknown> = { issueToken: true };
        if (opts.name !== undefined) body.name = opts.name;
        const router = await api<RouterConfig & { token?: string }>('POST', `/api/routers/${encodeURIComponent(source.id)}/clone`, body);
        if (opts.json) {
          console.log(JSON.stringify(router, null, 2));
          return;
        }
        printRoutingWarnings(router?.routingWarnings, 'stderr');
        console.log(chalk.green(`✓ Router "${router.name}" created as a copy of "${source.name}".`));
        console.log(chalk.gray(`  ID: ${router.id}`));
        console.log(chalk.gray(`  Kind: ${router.kind ?? 'router'}`));
        if (router.token) {
          console.log(chalk.bold('\nRouter token (save this — shown only once):'));
          console.log(chalk.yellow(router.token));
        } else {
          console.log(chalk.gray('  No token issued (a passthrough router without a real model has none).'));
        }
        console.log(chalk.gray('  Spend groups and token limits are not copied.'));
      } catch (err) {
        console.error(chalk.red(err instanceof ApiError ? err.message : `Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  // ── router edit ─────────────────────────────────────────────────────────────
  cmd.command('edit <router>')
    .description('Edit router name, timeout, trace content capture, moderation fallback, the quota token alert, the consumption alerts, the same model during tool use switch, the optimizers switch, the security switch, or the cache rewrite and costlier model switches')
    .addHelpText('after', `
Examples:
  routerly router edit my-api --name "My Production API"
  routerly router edit my-api --timeout 5000
  routerly router edit my-api --timeout 0
  routerly router edit my-api --trace-content
  routerly router edit my-api --no-trace-content
  routerly router edit my-api --moderation-fallback
  routerly router edit my-api --no-moderation-fallback
  routerly router edit my-api --quota-priority
  routerly router edit my-api --no-quota-priority
  routerly router edit my-api --quota-alert --quota-alert-tokens 500000
  routerly router edit my-api --no-quota-alert
  routerly router edit my-api --alert-quota-tokens-per-hour 200000
  routerly router edit my-api --alert-cache-writes-per-message 30000
  routerly router edit my-api --alert-cache-writes-per-message off
  routerly router edit my-api --keep-model-in-tool-loop
  routerly router edit my-api --no-keep-model-in-tool-loop
  routerly router edit my-api --reasoning-output hide
  routerly router edit my-api --reasoning-output default
  routerly router edit my-api --auxiliary-requests client
  routerly router edit my-api --auxiliary-requests models --auxiliary-model ollama/qwen3:8b
  routerly router edit my-api --auxiliary-requests off
  routerly router edit my-api --optimizers
  routerly router edit my-api --no-optimizers
  routerly router edit my-api --security
  routerly router edit my-api --no-security
  routerly router edit my-api --no-security --yes
  routerly router edit my-api --inhibit-cache-rewrites
  routerly router edit my-api --no-inhibit-cache-rewrites
  routerly router edit my-api --inhibit-costlier-models
  routerly router edit my-api --no-inhibit-costlier-models

  # Replace an orchestrator's candidates, in priority order (first = highest priority)
  routerly router edit my-api --candidate <router-id-1> --candidate <router-id-2>

  # Replace candidates, one with a usage limit
  routerly router edit my-api \\
    --candidate <router-id-1> --candidate <router-id-2> \\
    --candidate-limit <router-id-1>:cost:period:daily:50

To always serve the model the client names, require it in the model-preference routing policy:
  routerly router routing policy enable my-api model-preference --config '{"required":true}'
The client may name the model by its connection id (anthropic-oauth/claude-sonnet-5-5) or by its upstream name (claude-sonnet-5-5, what Claude Code sends).
If several connections of the router serve that model, they all count as the named model, in the router's order.

Candidate limit spec format (repeatable, requires a matching --candidate):
  <router-id>:<metric>:period:<period>:<value>
  <router-id>:<metric>:rolling:<amount>:<unit>:<value>

Metrics:  cost | calls | input_tokens | output_tokens | total_tokens
Periods:  hourly | daily | weekly | monthly | yearly
Units:    second | minute | hour | day | week | month
`)
    .option('--name <name>', 'New router name')
    .option('--timeout <ms>', 'New TTFT timeout per model attempt in milliseconds; without streaming it bounds the full response (0 disables it)')
    .option('--trace-content', 'Record prompts and answers in traces (off by default: metadata only)')
    .option('--no-trace-content', 'Record metadata only, no prompts or answers')
    .option('--moderation-fallback', 'When a provider refuses a request for content-policy reasons, try another model of the router on a different provider (at most two)')
    .option('--no-moderation-fallback', 'Return the original moderation refusal to the client (default)')
    .option('--quota-priority', 'Priority router for the quota-reserve policy: keeps using a quota-based model below the reserve threshold, while the other routers try pay-per-use models first (kind router only)')
    .option('--no-quota-priority', 'Not a priority router: below the threshold the quota-based model goes last (default)')
    .option('--quota-last-resort', 'Quota-based models (subscriptions, declared quota windows) go after the other models, unless the request names one (kind router only)')
    .option('--no-quota-last-resort', 'Quota-based models are ranked like the others')
    .option('--quota-alert', 'Notify when the tokens of one hour on quota models exceed the threshold (needs a threshold, kind router only)')
    .option('--no-quota-alert', 'Turn the quota token alert off; the saved threshold is kept')
    .option('--quota-alert-tokens <n>', 'Threshold of the quota token alert: input + output tokens of one UTC hour')
    .option('--alert-quota-tokens-per-hour <n|off>', 'Consumption alert: notify when the weighted quota tokens of the last 60 minutes exceed n; off turns it off keeping the threshold (kind router only)')
    .option('--alert-cache-writes-per-message <n|off>', 'Consumption alert: notify when the cache write tokens per message of the last 60 minutes exceed n (judged from 5 requests with cache writes); off turns it off keeping the threshold (kind router only)')
    .option('--optimizers', 'Run the optimizer pipeline on this router (off by default; the saved optimizer configuration is kept either way)')
    .option('--no-optimizers', 'Run no optimizer on this router; the saved optimizer configuration is kept')
    .option('--security', 'Run guardrails and PII on this router (off by default; the saved configuration is kept either way)')
    .option('--no-security', 'Run no guardrail or PII on this router after confirmation; the saved configuration is kept')
    .option('--yes', 'Confirm turning security off without asking')
    .option('--forward-unreadable', FORWARD_UNREADABLE_HELP)
    .option('--no-forward-unreadable', 'With security on, refuse what the checks cannot read (default)')
    .option('--auxiliary-requests <mode>', 'Who serves the auxiliary requests of a client (title, summary...): off (default) | client (the model the client asked for) | models (dedicated models, see --auxiliary-model; kind router only)')
    .option('--auxiliary-model <id>', 'Dedicated model for the auxiliary requests (repeatable, with --auxiliary-requests models; the first is tried first, the others are reserves)', (v, acc: string[]) => { acc.push(v); return acc; }, [] as string[])
    .option('--keep-model-in-tool-loop', 'Keep the same model for every tool step of a task, on all protocols (Chat Completions, Messages, Responses). Off by default: every step is routed again.')
    .option('--no-keep-model-in-tool-loop', 'Route every tool step of a task again; the model may change between steps (default)')
    .option('--reasoning-output <mode>', "Where the model's reasoning goes: standard (each endpoint's standard field), hide (kept out of chat answers, the trace keeps it) or default (remove the setting: the provider's answer goes out as is)")
    // ROUT-1070: declared positive first, so an untouched flag stays undefined. Cache rewrites need optimizers:manage on the server.
    .option('--inhibit-cache-rewrites', 'Inhibit cache rewrites: optimizers and compactor keep the cached part of a conversation as sent; rewriting it costs 1.25x the input price on the whole context (needs the optimizers permission)')
    .option('--no-inhibit-cache-rewrites', 'Let the optimizers and the compactor rewrite a cached prefix (default; needs the optimizers permission)')
    .option('--inhibit-costlier-models', 'Inhibit costlier models: never serve a model more expensive than the one the client asked for (kind router only)')
    .option('--no-inhibit-costlier-models', 'Let this router serve a model more expensive than the one the client asked for (default)')
    .option('--notification-channel <idOrName>', 'Also send this router\'s events to a notification channel (repeatable); replaces the existing override', (v, acc: string[]) => { acc.push(v); return acc; }, [] as string[])
    .option('--no-notification-channels', 'Remove the router\'s notification channel override')
    .option('--candidate <routerId>', "Candidate router for an orchestrator (repeatable); order of repetition sets priority; replaces the existing candidate list", (v, acc: string[]) => { acc.push(v); return acc; }, [] as string[])
    .option('--candidate-limit <spec>', 'Usage limit for a candidate router (repeatable); requires --candidate; see below for spec format', (v, acc: string[]) => { acc.push(v); return acc; }, [] as string[])
    // --trace-content declared before --no-trace-content, so an untouched flag stays
    // undefined and leaves the stored value alone.
    .action(async (nameOrId: string, opts: { name?: string; timeout?: string; traceContent?: boolean; moderationFallback?: boolean; quotaPriority?: boolean; quotaLastResort?: boolean; quotaAlert?: boolean; quotaAlertTokens?: string; alertQuotaTokensPerHour?: string; alertCacheWritesPerMessage?: string; keepModelInToolLoop?: boolean; reasoningOutput?: string; inhibitCacheRewrites?: boolean; inhibitCostlierModels?: boolean; auxiliaryRequests?: string; auxiliaryModel?: string[]; optimizers?: boolean; security?: boolean; yes?: boolean; forwardUnreadable?: boolean; notificationChannel: string[]; notificationChannels?: boolean; candidate: string[]; candidateLimit: string[] }, command: Command) => {
      const traceContent = opts.traceContent;
      const moderationFallback = opts.moderationFallback;
      rejectBothFlags(command, '--quota-priority', '--no-quota-priority');
      rejectBothFlags(command, '--quota-last-resort', '--no-quota-last-resort');
      rejectBothFlags(command, '--quota-alert', '--no-quota-alert');
      rejectBothFlags(command, '--optimizers', '--no-optimizers');
      rejectBothFlags(command, '--security', '--no-security');
      rejectBothFlags(command, '--forward-unreadable', '--no-forward-unreadable');
      rejectBothFlags(command, '--inhibit-cache-rewrites', '--no-inhibit-cache-rewrites');
      rejectBothFlags(command, '--inhibit-costlier-models', '--no-inhibit-costlier-models');
      const quotaPriority = opts.quotaPriority;
      const quotaLastResort = opts.quotaLastResort;
      const keepModelInToolLoop = opts.keepModelInToolLoop;
      let reasoningOutput: ReturnType<typeof reasoningOutputBody>;
      try { reasoningOutput = reasoningOutputBody(opts.reasoningOutput); } catch (err) { console.error(chalk.red(`Error: ${(err as Error).message}`)); process.exit(1); }
      let auxiliaryRequests: ReturnType<typeof auxiliaryRequestsBody>;
      try { auxiliaryRequests = auxiliaryRequestsBody(opts); } catch (err) { console.error(chalk.red(`Error: ${(err as Error).message}`)); process.exit(1); }
      let usageAlertFlags: ReturnType<typeof parseUsageAlertFlags>;
      try { usageAlertFlags = parseUsageAlertFlags(opts); } catch (err) { console.error(chalk.red(`Error: ${(err as Error).message}`)); process.exit(1); }
      const optimizersEnabled = opts.optimizers;
      const securityEnabled = opts.security;
      const forwardUnreadableRequests = opts.forwardUnreadable;
      const inhibitCacheRewrites = opts.inhibitCacheRewrites;
      const inhibitCostlierModels = opts.inhibitCostlierModels;
      const clearChannels = opts.notificationChannels === false;
      const alertFlags = opts.quotaAlert !== undefined || opts.quotaAlertTokens !== undefined
        || usageAlertFlags.quotaRate !== undefined || usageAlertFlags.cacheWrites !== undefined;
      if (!alertFlags && !opts.name && opts.timeout === undefined && traceContent === undefined && moderationFallback === undefined && quotaPriority === undefined && quotaLastResort === undefined && keepModelInToolLoop === undefined && reasoningOutput === undefined && auxiliaryRequests === undefined && optimizersEnabled === undefined && securityEnabled === undefined && forwardUnreadableRequests === undefined && inhibitCacheRewrites === undefined && inhibitCostlierModels === undefined && !opts.candidate.length && !opts.candidateLimit.length && !opts.notificationChannel.length && !clearChannels) {
        console.error(chalk.red('Provide at least --name, --timeout, --trace-content, --moderation-fallback, --quota-priority, --quota-last-resort, --quota-alert / --no-quota-alert, --quota-alert-tokens, --alert-quota-tokens-per-hour, --alert-cache-writes-per-message, --keep-model-in-tool-loop, --reasoning-output, --auxiliary-requests, --optimizers / --no-optimizers, --security / --no-security, --forward-unreadable / --no-forward-unreadable, --inhibit-cache-rewrites / --no-inhibit-cache-rewrites, --inhibit-costlier-models / --no-inhibit-costlier-models or --candidate (or --candidate-limit, --notification-channel, --no-notification-channels).'));
        process.exit(1);
      }
      try {
        const router = await resolveRouter(nameOrId);
        const quotaAlert = quotaAlertBody(opts, router.quotaConsumptionAlert);
        if (quotaAlert !== undefined && (router.kind ?? 'router') !== 'router') throw new Error('The quota token alert applies to routers of kind router only. Nothing was changed.');
        const usageAlerts = usageAlertsBody(usageAlertFlags, router.usageAlerts);
        if (usageAlerts !== undefined && (router.kind ?? 'router') !== 'router') throw new Error('Consumption alerts apply to routers of kind router only. Nothing was changed.');
        // Turning security off from on is confirmed before anything is written (ROUT-924). Nothing is sent
        // when the answer is no, not even the other options of this command.
        let confirmDisableSecurity = false;
        if (securityEnabled === false && router.securityEnabled === true) {
          const sec = await api<SecurityPreview>('POST', '/api/security/preview', { routerId: router.id });
          console.log(chalk.yellow(`Turning security off on "${router.name}" stops ${sec.active.rules} rule(s) and ${sec.active.piiPolicies} PII polic${sec.active.piiPolicies === 1 ? 'y' : 'ies'}.`));
          if (!opts.yes) {
            if (!process.stdin.isTTY) {
              console.error(chalk.red('Turning security off needs confirmation: run in a terminal or pass --yes. Nothing was changed.'));
              process.exit(1);
            }
            const { ok } = await ask([{ type: 'confirm', name: 'ok', message: `Turn security off on "${router.name}"?`, default: false }]) as { ok: boolean };
            if (!ok) return void console.log('Cancelled.');
          }
          confirmDisableSecurity = true;
        }
        // --candidate given → full replace of the router's candidates array (mirrors
        // --fallback-models' replace semantics elsewhere in this file). Kind is fixed
        // at creation and not editable here — the server still owns the invariant that
        // an orchestrator needs at least one candidate.
        const candidates = opts.candidate.length ? opts.candidate.map(parseCandidateSpec) : undefined;
        if (opts.candidateLimit.length) {
          if (!candidates) {
            console.error(chalk.red('--candidate-limit requires --candidate (full candidate list) on `router edit`.'));
            process.exit(1);
          }
          applyCandidateLimits(candidates, opts.candidateLimit);
        }
        let notifications: { channels: string[] } | null | undefined;
        if (opts.notificationChannel.length) {
          const all = await api<{ id: string; name?: string }[]>('GET', '/api/notifications/channels');
          notifications = { channels: opts.notificationChannel.map(ref => {
            const hit = all.find(c => c.id === ref) ?? all.find(c => c.name === ref);
            if (!hit) throw new Error(`Notification channel "${ref}" not found.`);
            return hit.id;
          }) };
        } else if (clearChannels) {
          notifications = null;
        }
        const saved = await routerWrite<RouterConfig>('PUT', router, '', {
          name: opts.name ?? router.name,
          timeoutMs: opts.timeout !== undefined ? parseTimeoutOption(opts.timeout) : router.timeoutMs,
          autoRouting: router.autoRouting,
          routingModelId: router.routingModelId,
          fallbackRoutingModelIds: router.fallbackRoutingModelIds,
          // No policies: the PUT keeps the stored list, so an old entry it would now refuse never blocks a rename.
          models: router.models,
          ...(traceContent !== undefined ? { traceContent } : {}),
          ...(moderationFallback !== undefined ? { moderationFallback } : {}),
          ...(quotaPriority !== undefined ? { quotaPriority } : {}),
          ...(quotaLastResort !== undefined ? { quotaLastResort } : {}),
          ...(quotaAlert !== undefined ? { quotaConsumptionAlert: quotaAlert } : {}),
          ...(usageAlerts !== undefined ? { usageAlerts } : {}),
          ...(keepModelInToolLoop !== undefined ? { keepModelInToolLoop } : {}),
          ...(reasoningOutput !== undefined ? { reasoningOutput } : {}),
          ...(auxiliaryRequests !== undefined ? { auxiliaryRequests } : {}),
          ...(inhibitCacheRewrites !== undefined ? { inhibitCacheRewrites } : {}),
          ...(inhibitCostlierModels !== undefined ? { inhibitCostlierModels } : {}),
          ...(optimizersEnabled !== undefined ? { optimizersEnabled } : {}),
          ...(securityEnabled !== undefined ? { securityEnabled, ...(confirmDisableSecurity ? { confirmDisableSecurity: true } : {}) } : {}),
          ...(forwardUnreadableRequests !== undefined ? { forwardUnreadableRequests } : {}),
          ...(notifications !== undefined ? { notifications } : {}),
          ...(candidates !== undefined ? { candidates } : {}),
        });
        printRoutingWarnings(saved?.routingWarnings, 'stderr');
        console.log(chalk.green(`✓ Router "${router.name}" updated.`));
        if (forwardUnreadableRequests === true) {
          warnIfFeatureOff({ name: router.name, securityEnabled: securityEnabled ?? router.securityEnabled === true }, 'security');
        }
        const editWarn = localTimeoutWarning(opts.timeout !== undefined ? parseTimeoutOption(opts.timeout) : router.timeoutMs, router.models);
        if (editWarn) console.log(chalk.yellow(editWarn));
      } catch (err) {
        if (err instanceof ApiError && err.status === 409 && err.code !== 'revision_conflict') {
          console.error(chalk.red(err.message));
        } else if (!(err instanceof ApiError)) {
          console.error(chalk.red(`Error: ${(err as Error).message}`));
        } else {
          console.error(chalk.red(`Error: ${err.message}`));
        }
        process.exit(1);
      }
    });

  // ── router remove ───────────────────────────────────────────────────────────
  cmd.command('remove <router>')
    .description('Remove a router by name or ID')
    .addHelpText('after', `
Examples:
  routerly router remove my-api
  routerly router remove a1b2c3d4-e5f6-7890-abcd-ef1234567890
`)
    .action(async (nameOrId: string) => {
      try {
        const router = await resolveRouter(nameOrId);
        await api<void>('DELETE', `/api/routers/${encodeURIComponent(router.id)}`);
        console.log(chalk.green(`✓ Router "${router.name}" removed.`));
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  // ── subgroups ────────────────────────────────────────────────────────────────
  cmd.addCommand(makeRoutingCommand());
  cmd.addCommand(makeCallConfigCommand());
  cmd.addCommand(makePrivacyCommand());
  cmd.addCommand(makeCompactorCommand());
  cmd.addCommand(makeRewriteCommand());
  cmd.addCommand(makeModelSubCommand());
  cmd.addCommand(makePassthroughCommand());
  cmd.addCommand(makeTokenSubCommand());
  cmd.addCommand(makeMemberCommand());  

  // ── router guardrails <router> ─────────────────────────────────────────────
  cmd.command('guardrails <router>')
    .description('Show or update guardrails config for a router')
    .option('--add-rule', 'Add a new rule (interactive wizard)')
    .option('--remove-rule <index>', 'Remove rule by 0-based index')
    .option('--rule <index>', 'Rule to change with --request-rounds or --request-scope (0-based index)')
    .option('--request-scope <scope>', "Which text of a request --rule checks: user (the user's text only), new (all new text, default) or conversation")
    .option('--injection-scope <scope>', 'Which text the injection detection checks: user, new (default) or conversation')
    .option('--request-rounds <mode>', 'How often the request judge of --rule runs in a tool-call loop: every (default) or first (skips a tool round only when the server already judged that conversation; no effect on passthrough routers)')
    .option('--json', 'Output raw JSON (show only)')
    .addHelpText('after', `
Examples:
  routerly router guardrails my-api
  routerly router guardrails my-api --add-rule
  routerly router guardrails my-api --remove-rule 2
  routerly router guardrails my-api --rule 0 --request-rounds first
  routerly router guardrails my-api --rule 0 --request-scope conversation
  routerly router guardrails my-api --injection-scope user
`)
    .action(async (nameOrId: string, opts: {
      addRule?: boolean; removeRule?: string; json?: boolean; requestRounds?: string;
    } & ScopeOpts) => {
      try {
        const router = await resolveRouter(nameOrId);
        const current: GuardrailConfig = router.guardrails ?? { rules: [] };

        const changesRule = opts.requestRounds !== undefined || opts.requestScope !== undefined;
        if ((opts.rule !== undefined) !== changesRule) {
          cliFail('--rule goes with --request-rounds or --request-scope.');
        }
        if (opts.rule !== undefined && opts.removeRule !== undefined) {
          cliFail('--rule and --remove-rule cannot be used together: the index would be ambiguous.');
        }
        if (opts.requestRounds !== undefined && opts.requestRounds !== 'every' && opts.requestRounds !== 'first') {
          cliFail('--request-rounds must be one of: every, first.');
        }
        const isUpdate = opts.addRule || opts.removeRule !== undefined || changesRule || opts.injectionScope !== undefined;

        if (!isUpdate) {
          // ── show ──────────────────────────────────────────────────────────────
          if (opts.json) {
            console.log(JSON.stringify(current, null, 2));
            return;
          }
          console.log(chalk.bold(`\nGuardrails — ${router.name}\n`));
          console.log(`Injection detection: ${current.detectInjection ? 'on' : 'off'} (reads: ${current.injectionScope ?? 'new'})`);

          if (!current.rules.length) {
            console.log(chalk.dim('  No rules configured.'));
          } else {
            const col: [number, number, number, number] = [4, 12, 10, 0];
            const header = ['#', 'Type', 'Target', 'Summary'].map((h, i) => chalk.bold(h).padEnd(col[i] ?? 0));
            console.log('Rules:');
            console.log('  ' + header.join('  '));
            current.rules.forEach((rule, idx) => {
              const summary = rulesSummary(rule);
              const cells = [
                String(idx).padEnd(col[0]),
                rule.type.padEnd(col[1]),
                (rule.target ?? 'inject').padEnd(col[2]),
                summary,
              ];
              console.log('  ' + cells.join('  '));
            });
          }
          console.log('');
          return;
        }

        // ── mutate ───────────────────────────────────────────────────────────────
        // Scopes first: a refused value or rule writes nothing and starts no wizard. --rule names a saved rule.
        const scoped = applyGuardrailScopes(current, opts);
        const updated: GuardrailConfig = { ...scoped, rules: [...scoped.rules] };

        if (opts.removeRule !== undefined) {
          const idx = parseInt(opts.removeRule, 10);
          if (isNaN(idx) || idx < 0 || idx >= updated.rules.length) {
            console.error(chalk.red(`Error: rule index ${opts.removeRule} out of bounds (0-${updated.rules.length - 1})`));
            process.exit(1);
          }
          updated.rules.splice(idx, 1);
        }

        if (opts.requestRounds !== undefined) {
          const idx = ruleIndex(opts.rule, updated.rules.length);
          const target = updated.rules[idx]!;
          if (!judgesRequests(target.target)) cliFail('Error: --request-rounds applies to rules that judge requests (target request or both).');
          const { requestRounds: _drop, ...rest } = target;
          updated.rules[idx] = opts.requestRounds === 'first' ? { ...rest, requestRounds: 'first' } : rest;
        }

        if (opts.addRule) {
          const newRule = await runAddRuleWizard();
          updated.rules.push(newRule);
        }

        await routerWrite<void>('PATCH', router, '/guardrails', { guardrails: updated });
        console.log(chalk.green(`Guardrails updated for "${router.name}".`));
        if (opts.injectionScope !== undefined && !updated.detectInjection) console.error(chalk.yellow(INJECTION_OFF_WARNING));
        warnIfFeatureOff(router, 'security');
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  // ── router pii <router> ────────────────────────────────────────────────────
  const piiCmd = new Command('pii').description('Manage PII detection policies for a router');

  piiCmd.command('list <router>')
    .description('List PII policies for a router')
    .option('--json', 'Output raw JSON')
    .addHelpText('after', `
Examples:
  routerly router pii list my-api
  routerly router pii list my-api --json
`)
    .action(async (nameOrId: string, opts: { json?: boolean }) => {
      try {
        const router = await resolveRouter(nameOrId);
        const pii = (router as RouterConfig & { pii?: PiiConfig }).pii ?? { policies: [] };
        const policies = pii.policies ?? [];
        if (opts.json) {
          console.log(JSON.stringify(pii, null, 2));
          return;
        }
        console.log(chalk.bold(`\nPII policies — ${router.name}`));
        if (!policies.length) {
          console.log(chalk.dim('  No PII policies configured.'));
          console.log('');
          return;
        }
        const table = new Table({
          head: ['#', 'Enabled', 'Mode', 'Target', 'Entities', 'Patterns', 'Buffer'].map(h => chalk.cyan(h)),
        });
        policies.forEach((p, i) => {
          const enabled = p.enabled !== false ? chalk.green('yes') : chalk.dim('no');
          const entities = p.entities?.join(', ') || chalk.dim('(none)');
          const patterns = p.customPatterns?.length ? String(p.customPatterns.length) : chalk.dim('0');
          // Reversible always masks the request and restores the answer: no target choice; buffer only applies when the response is covered.
          const reversible = p.mode === 'reversible';
          const coversResponse = !reversible && p.target !== 'request';
          const buffer = !coversResponse ? chalk.dim('-') : p.outputBufferSize !== undefined ? String(p.outputBufferSize) : chalk.dim('30');
          table.push([i, enabled, p.mode ?? 'redact', reversible ? chalk.dim('-') : p.target, entities, patterns, buffer]);
        });
        console.log(table.toString());
        console.log('');
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  piiCmd.command('add <router>')
    .description('Add a PII policy to a router (interactive wizard)')
    .option('--mode <mode>', 'redact (default: replace with a fixed label) or reversible (numbered placeholders restored in the answer)')
    .addHelpText('after', `
Examples:
  routerly router pii add my-api
  routerly router pii add my-api --mode reversible

Reversible mode masks the request with [EMAIL_1]-style placeholders and restores the
original values in the answer returned to you; the wizard does not ask for a target.
The mapping lives in memory for one request only. It is not available on verbatim
pass-through routes (those answer 422 instead of sending the value).
`)
    .action(async (nameOrId: string, opts: { mode?: string }) => {
      try {
        if (opts.mode !== undefined && opts.mode !== 'redact' && opts.mode !== 'reversible') {
          console.error(chalk.red('Error: --mode must be "redact" or "reversible".'));
          process.exit(1);
        }
        const router = await resolveRouter(nameOrId);
        const pii = (router as RouterConfig & { pii?: PiiConfig }).pii ?? { policies: [] };
        const policies = [...(pii.policies ?? [])];

        const reversible = opts.mode === 'reversible';
        const ans = await ask([
          // Reversible has no side to pick: the request is always masked and the answer always restored.
          ...(reversible ? [] : [{ type: 'select', name: 'target', message: 'Apply to:', choices: ['request', 'response', 'both'] }]),
          { type: 'input', name: 'entities', message: 'Entity types to detect (comma-separated, e.g. EMAIL,PHONE,SSN — leave empty for none):', default: '' },
          { type: 'input', name: 'customPatterns', message: 'Custom regex patterns (comma-separated — leave empty for none):', default: '' },
        ]) as { target: 'request' | 'response' | 'both'; entities: string; customPatterns: string };

        let outputBufferSize: number | undefined;
        if (!reversible && (ans.target === 'response' || ans.target === 'both')) {
          const bufAns = await ask([{
            type: 'input',
            name: 'outputBufferSize',
            message: 'Streaming output buffer size in chars (default 30):',
            default: '30',
            validate: (v: string) => { const n = parseInt(v); return (!isNaN(n) && n >= 10 && n <= 500) || 'Must be a number between 10 and 500'; },
          }]) as { outputBufferSize: string };
          const n = parseInt(bufAns.outputBufferSize);
          if (n !== 30) outputBufferSize = n;
        }

        const policy: PiiPolicy = { enabled: true, target: reversible ? 'request' : ans.target };
        if (reversible) policy.mode = 'reversible';
        const entities = ans.entities.split(',').map((s: string) => s.trim()).filter(Boolean) as PiiPolicy['entities'];
        if (entities?.length) policy.entities = entities;
        const patterns = ans.customPatterns.split(',').map((s: string) => s.trim()).filter(Boolean);
        if (patterns.length) policy.customPatterns = patterns;
        if (outputBufferSize !== undefined) policy.outputBufferSize = outputBufferSize;

        policies.push(policy);
        await routerWrite<void>('PATCH', router, '/guardrails', { pii: { policies } });
        console.log(chalk.green(`PII policy added to "${router.name}".`));
        warnIfFeatureOff(router, 'security');
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  piiCmd.command('remove <router> <index>')
    .description('Remove a PII policy from a router by its index (see `pii list`)')
    .addHelpText('after', `
Examples:
  routerly router pii remove my-api 0
`)
    .action(async (nameOrId: string, indexStr: string) => {
      try {
        const router = await resolveRouter(nameOrId);
        const pii = (router as RouterConfig & { pii?: PiiConfig }).pii ?? { policies: [] };
        const before = pii.policies ?? [];
        const index = Number(indexStr);
        if (!Number.isInteger(index) || index < 0 || index >= before.length) {
          console.error(chalk.red(`Invalid index "${indexStr}". Use \`pii list\` to see valid indices (0 to ${Math.max(0, before.length - 1)}).`));
          process.exit(1);
        }
        const policies = before.filter((_, i) => i !== index);
        await routerWrite<void>('PATCH', router, '/guardrails', { pii: { policies } });
        console.log(chalk.green(`PII policy #${index} removed from "${router.name}".`));
        warnIfFeatureOff(router, 'security');
      } catch (err) {
        console.error(chalk.red(`Error: ${(err as Error).message}`));
        process.exit(1);
      }
    });

  cmd.addCommand(piiCmd);

  return cmd;
}
