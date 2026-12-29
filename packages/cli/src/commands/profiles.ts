import { Command, Option } from 'commander';
import chalk from 'chalk';
import Table from 'cli-table3';
import { api, ApiError } from '../api.js';
import { routerWrite, fail as failWithCode } from '../lib/router-write.js';
import { policyLines, updatePolicyList } from '../lib/policies.js';
import { readCallConfigArg, printCallConfig, parseFixedEffort, applyFixedEffort } from '../lib/call-config.js';
import type { CallConfig } from '@routerly/shared';
import { readPrivacyArg, printPrivacyRequirements } from '../lib/privacy.js';
import { printRoutingWarnings } from '../lib/routing-warnings.js';
import { warnIfFeatureOff } from '../lib/feature-switch.js';
import { INJECTION_OFF_WARNING, applyGuardrailScopes, judgesRequests, type ScopeOpts } from '../lib/guardrail-scopes.js';
import { DEFAULT_RANKING_ALGORITHM, RANKING_ALGORITHMS, RANKING_DECISION_MIN_CONFIDENCE, ROUTING_POLICY_TYPES, SELECTOR_TYPES, type RankingDecisionConfig } from '@routerly/shared';
import { addRankingDecisionOptions, rankingDecisionBody, type RankingDecisionOpts } from '../lib/ranking-decision.js';
import type { FallbackStrategyType, GuardrailConfig, Profile, ProfileKind, RouterConfig, RoutingProfile } from '@routerly/shared';

// ponytail: no interactive editor for profile bodies in CLI v1; edit via dashboard or clone+PATCH. Add when a headless-edit need is proven.

const KINDS: ProfileKind[] = ['routing', 'optimizer', 'security'];
const FALLBACK_STRATEGIES: FallbackStrategyType[] = ['next-best', 'retry-after-cooldown', 'abort'];
const DEFAULT_FALLBACK_STRATEGY: FallbackStrategyType = 'next-best';

/** Router field each kind binds to, mirroring the service (modules/api/profiles.ts). */
const ROUTER_FIELD: Record<ProfileKind, 'routingProfileId' | 'optimizerProfileId' | 'securityProfileId'> = {
  routing: 'routingProfileId',
  optimizer: 'optimizerProfileId',
  security: 'securityProfileId',
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

function fail(message: string): never {
  console.error(chalk.red(message));
  process.exit(1);
}

function handleError(err: unknown): never {
  if (err instanceof ApiError) fail(`Error: ${err.message}`);
  return fail(String(err));
}

function rankingOption(description: string): Option {
  return new Option('--ranking-algorithm <id>', description).choices(RANKING_ALGORITHMS);
}

function selectorOption(description: string): Option {
  return new Option('--selector <type>', description).choices(SELECTOR_TYPES);
}

function fallbackOption(description: string): Option {
  return new Option('--fallback-strategy <strategy>', description).choices(FALLBACK_STRATEGIES);
}

function warnIfAbort(strategy: string | undefined): void {
  if (strategy === 'abort') {
    console.error(chalk.yellow('Warning: "abort" fails the request on the first provider error, without trying other models.'));
  }
}

function parseKind(value: string): ProfileKind {
  if (!KINDS.includes(value as ProfileKind)) {
    fail(`Unknown kind "${value}". Expected one of: ${KINDS.join(', ')}.`);
  }
  return value as ProfileKind;
}

async function resolveRouter(nameOrId: string): Promise<RouterConfig> {
  const routers = await api<RouterConfig[]>('GET', '/api/routers');
  const router = routers.find(p => p.id === nameOrId || p.name === nameOrId);
  if (!router) {
    fail(`Router "${nameOrId}" not found. Run \`routerly router list\` to see available routers.`);
  }
  return router;
}

async function fetchProfiles(kind?: ProfileKind): Promise<Profile[]> {
  const query = kind ? `?kind=${encodeURIComponent(kind)}` : '';
  return api<Profile[]>('GET', `/api/profiles${query}`);
}

/**
 * Resolves the profile a policy change applies to (ROUT-1216): it must exist,
 * be of kind routing and be a user profile. Built-ins are refused before any
 * write, with the clone command as the way out; the API route answers the same
 * with `409 immutable_builtin_profile` for direct API calls.
 */
async function resolvePolicyProfile(id: string): Promise<RoutingProfile> {
  const profiles = await fetchProfiles();
  const profile = profiles.find(p => p.id === id);
  if (!profile) {
    fail(`Profile "${id}" not found. Run \`routerly profiles list\` to see available profiles.`);
  }
  if (profile.kind !== 'routing') {
    fail(`Error: policies apply to routing profiles only; "${id}" has kind ${profile.kind}.`);
  }
  if (profile.builtin) {
    fail(`Profile "${id}" is a built-in profile and cannot be changed. Clone it first with \`routerly profiles clone ${id} --label "<name>"\`.`);
  }
  return profile;
}

/** A parsed --call-config that is an object; anything else goes to the service as is, which answers 400. */
function isConfigObject(v: unknown): v is CallConfig {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** One-line, kind-specific summary for the list table. */
function summarize(profile: Profile): string {
  switch (profile.kind) {
    case 'routing':
      return `${profile.policies.filter(p => p.enabled).length} active policies, selector ${profile.selector}, fallback ${profile.fallbackStrategy ?? DEFAULT_FALLBACK_STRATEGY}`;
    case 'optimizer':
      return `${profile.optimizers.steps.filter(s => s.enabled).length}/${profile.optimizers.steps.length} steps enabled`;
    case 'security':
      return `${profile.guardrails.rules.length} guardrail rules, ${profile.pii.policies.length} PII policies${profile.guardrails.detectInjection ? ', injection detection' : ''}`;
  }
}

/** Kind-specific detail block for `profiles show`. */
function printDetails(profile: Profile): void {
  if (profile.kind === 'routing') {
    console.log(chalk.gray('selector:         ') + profile.selector);
    console.log(chalk.gray('ranking algorithm: ') + (profile.rankingAlgorithm ?? DEFAULT_RANKING_ALGORITHM));
    if (profile.rankingAlgorithm === 'decision-model') {
      const d = profile.rankingDecision;
      console.log(chalk.gray('decision model:   ') + (d ? d.model + (d.fallbackModelIds?.length ? ` (reserves: ${d.fallbackModelIds.join(', ')})` : '') : chalk.yellow('(not set)')));
      if (d) console.log(chalk.gray('min confidence:   ') + String(d.minConfidence ?? RANKING_DECISION_MIN_CONFIDENCE) + (d.minConfidence === undefined ? chalk.gray(' (default)') : ''));
    }
    console.log(chalk.gray('fallback strategy: ') + (profile.fallbackStrategy ?? DEFAULT_FALLBACK_STRATEGY));
    console.log(chalk.bold('\nPolicies:'));
    if (profile.policies.length === 0) console.log(chalk.gray('  (none)'));
    for (const l of policyLines(profile.policies)) console.log(`  - ${l}`);
    console.log(chalk.bold('\nCall configuration:'));
    printCallConfig(profile.callConfig);
    console.log(chalk.bold('\nPrivacy requirements:'));
    printPrivacyRequirements(profile.privacyRequirements);
    return;
  }
  if (profile.kind === 'optimizer') {
    console.log(chalk.bold('\nOptimizers (in execution order):'));
    if (profile.optimizers.steps.length === 0) console.log(chalk.gray('  (none)'));
    for (const s of profile.optimizers.steps) {
      const threshold = s.threshold !== undefined ? `, threshold ${s.threshold}` : '';
      console.log(`  - ${s.id} (${s.enabled ? 'enabled' : 'disabled'}${threshold})`);
    }
    return;
  }
  console.log(chalk.gray('detectInjection:  ') + (profile.guardrails.detectInjection ? 'yes' : 'no')
    + ` (injectionScope: ${profile.guardrails.injectionScope ?? 'new'})`);
  console.log(chalk.bold('\nGuardrail rules:'));
  if (profile.guardrails.rules.length === 0) console.log(chalk.gray('  (none)'));
  for (const r of profile.guardrails.rules) {
    const actions = [r.block ? 'block' : null, r.log ? 'log' : null].filter(Boolean).join('+') || 'monitor';
    console.log(`  - ${r.type} on ${r.target ?? 'request'}, ${actions} (${r.enabled === false ? 'disabled' : 'enabled'}${r.requestRounds === 'first' ? ', first round only' : ''})${judgesRequests(r.target) ? ` [reads: ${r.requestScope ?? 'new'}]` : ''}`);
  }
  console.log(chalk.bold('\nPII policies:'));
  if (profile.pii.policies.length === 0) console.log(chalk.gray('  (none)'));
  for (const p of profile.pii.policies) {
    const entities = p.entities?.length ? p.entities.join(', ') : 'all';
    console.log(`  - ${entities} (${p.mode ?? 'redact'}, ${p.target}, ${p.enabled === false ? 'disabled' : 'enabled'})`);
  }
}

export function makeProfilesCommand(): Command {
  const cmd = new Command('profiles').description('Manage routing, optimizer and security profiles');

  // ── profiles list ────────────────────────────────────────────────────────────
  cmd.command('list')
    .description('List all profiles (built-in and user), optionally filtered by kind')
    .option('--kind <kind>', `Filter by kind: ${KINDS.join(', ')}`)
    .option('--json', 'Output raw JSON')
    .addHelpText('after', `
Examples:
  routerly profiles list
  routerly profiles list --kind optimizer
  routerly profiles list --json
`)
    .action(async (opts: { kind?: string; json?: boolean }) => {
      try {
        const kind = opts.kind ? parseKind(opts.kind) : undefined;
        const profiles = await fetchProfiles(kind);
        if (opts.json) {
          console.log(JSON.stringify(profiles, null, 2));
          return;
        }
        if (profiles.length === 0) {
          console.log(chalk.yellow('No profiles found.'));
          return;
        }
        const table = new Table({
          head: ['ID', 'Kind', 'Label', 'Builtin', 'Version', 'Summary'].map(h => chalk.cyan(h)),
        });
        for (const p of profiles) {
          table.push([p.id, p.kind, p.label, p.builtin ? 'yes' : 'no', p.version, summarize(p)]);
        }
        console.log(table.toString());
      } catch (err) {
        handleError(err);
      }
    });

  // ── profiles show ────────────────────────────────────────────────────────────
  cmd.command('show <id>')
    .description('Show details of a profile')
    .option('--json', 'Output raw JSON')
    .addHelpText('after', `
Examples:
  routerly profiles show auto
  routerly profiles show auto --json
`)
    .action(async (id: string, opts: { json?: boolean }) => {
      try {
        const profiles = await fetchProfiles();
        const profile = profiles.find(p => p.id === id);
        if (!profile) {
          fail(`Profile "${id}" not found. Run \`routerly profiles list\` to see available profiles.`);
        }
        if (opts.json) {
          console.log(JSON.stringify(profile, null, 2));
          return;
        }
        console.log(chalk.gray('id:               ') + profile.id);
        console.log(chalk.gray('kind:             ') + profile.kind);
        console.log(chalk.gray('label:            ') + profile.label);
        console.log(chalk.gray('builtin:          ') + (profile.builtin ? 'yes' : 'no'));
        console.log(chalk.gray('version:          ') + profile.version);
        if (profile.baseId) console.log(chalk.gray('baseId:           ') + profile.baseId);
        printDetails(profile);
      } catch (err) {
        handleError(err);
      }
    });

  // ── profiles create ──────────────────────────────────────────────────────────
  addRankingDecisionOptions(cmd.command('create'))
    .description('Create an empty profile of the given kind, to be filled in from the dashboard')
    .requiredOption('--kind <kind>', `Profile kind: ${KINDS.join(', ')}`)
    .requiredOption('--label <label>', 'Label for the new profile')
    .option('--call-config <json|@file>', 'Call configuration (effort / max output tokens / verbosity by complexity), routing kind only: inline JSON or @path')
    .option('--fixed-effort <on|off>', "Fixed effort per task in the --call-config JSON (routing only); an enabled config that does not name it starts on")
    .option('--privacy-requirements <json|@file>', 'Privacy requirements ({zeroRetention, noTraining, regions, verifiedOnly}), routing kind only: inline JSON or @path')
    .addOption(rankingOption('Ranking algorithm (routing profiles only)'))
    .addOption(selectorOption('Selector (routing profiles only): argmax picks the top score, weighted-random picks proportionally to the score'))
    .addOption(fallbackOption('What to do when a model fails: next-best | retry-after-cooldown | abort (routing profiles only)'))
    .option('--json', 'Output raw JSON')
    .addHelpText('after', `
Examples:
  routerly profiles create --kind routing --label "My Routing"
  routerly profiles create --kind routing --label "EU only" --privacy-requirements '{"regions":["eu"],"noTraining":true}'
  routerly profiles create --kind routing --label "Spread" --selector weighted-random
  routerly profiles create --kind routing --label "Strict" --fallback-strategy abort
  routerly profiles create --kind routing --label "My Routing" --ranking-algorithm default
  routerly profiles create --kind routing --label "Arbiter" --ranking-algorithm decision-model --ranking-model jev
  routerly profiles create --kind routing --label "Capped" --call-config @call-config.json
  routerly profiles create --kind routing --label "Capped" --call-config @call-config.json --fixed-effort off
  routerly profiles create --kind routing --label "Capped" --call-config '{"enabled":true,"policies":[{"type":"tokens","enabled":true}],"tiers":{"low":{"maxOutputTokens":512}}}'
  routerly profiles create --kind security --label "My Guardrails" --json
`)
    .action(async (opts: { kind: string; label: string; rankingAlgorithm?: string; selector?: string; fallbackStrategy?: string; callConfig?: string; fixedEffort?: string; privacyRequirements?: string; json?: boolean } & RankingDecisionOpts) => {
      try {
        const kind = parseKind(opts.kind);
        const rankingDecision = rankingDecisionBody(opts);
        if (rankingDecision && kind !== 'routing') fail('--ranking-model is only valid with --kind routing.');
        if (opts.rankingAlgorithm !== undefined && kind !== 'routing') {
          fail('--ranking-algorithm is only valid with --kind routing.');
        }
        if (opts.selector !== undefined && kind !== 'routing') fail('Error: --selector only applies to routing profiles.');
        if (opts.fallbackStrategy !== undefined && kind !== 'routing') fail('--fallback-strategy is only valid with --kind routing.');
        if (opts.callConfig !== undefined && kind !== 'routing') fail('Error: --call-config only applies to routing profiles.');
        if (opts.fixedEffort !== undefined && kind !== 'routing') fail('Error: --fixed-effort only applies to routing profiles.');
        if (opts.fixedEffort !== undefined && opts.callConfig === undefined) fail('Error: This profile has no call configuration: add --call-config.');
        if (opts.privacyRequirements !== undefined && kind !== 'routing') fail('Error: --privacy-requirements only applies to routing profiles.');
        const fixedEffort = opts.fixedEffort !== undefined ? parseFixedEffort(opts.fixedEffort) : undefined;
        const callConfig = opts.callConfig !== undefined ? readCallConfigArg(opts.callConfig) : undefined;
        const fixedEffortLines = isConfigObject(callConfig) ? applyFixedEffort(callConfig, { flag: fixedEffort, hadSaved: false, fromJson: 'fixedEffortPerTask' in callConfig }) : [];
        const privacyRequirements = opts.privacyRequirements !== undefined ? readPrivacyArg(opts.privacyRequirements, 'privacy requirements') : undefined;
        const profile = await api<Profile>('POST', '/api/profiles', {
          kind,
          label: opts.label,
          ...(opts.rankingAlgorithm !== undefined ? { rankingAlgorithm: opts.rankingAlgorithm } : {}),
          ...(rankingDecision ? { rankingDecision } : {}),
          ...(opts.selector !== undefined ? { selector: opts.selector } : {}),
          ...(opts.fallbackStrategy !== undefined ? { fallbackStrategy: opts.fallbackStrategy } : {}),
          ...(callConfig !== undefined ? { callConfig } : {}),
          ...(privacyRequirements !== undefined ? { privacyRequirements } : {}),
        });
        warnIfAbort(opts.fallbackStrategy);
        if (opts.json) {
          console.log(JSON.stringify(profile, null, 2));
          return;
        }
        console.log(chalk.green(`✓ Created ${profile.kind} profile "${profile.label}" -> ${profile.id}`));
        for (const l of fixedEffortLines) console.log(l);
      } catch (err) {
        handleError(err);
      }
    });

  // ── profiles update ──────────────────────────────────────────────────────────
  addRankingDecisionOptions(cmd.command('update <id>'))
    .description('Update a user profile (built-ins cannot be changed)')
    .option('--label <label>', 'New label')
    .addOption(rankingOption('Ranking algorithm (routing profiles only)'))
    .addOption(selectorOption('Selector (routing profiles only): argmax or weighted-random'))
    .addOption(fallbackOption('What to do when a model fails: next-best | retry-after-cooldown | abort (routing profiles only)'))
    .option('--call-config <json|@file>', 'Replace the call configuration (routing profiles only): inline JSON or @path')
    .option('--clear-call-config', 'Remove the call configuration')
    .option('--fixed-effort <on|off>', 'Fixed effort per task in the saved call configuration, or in --call-config (routing profiles only)')
    .option('--privacy-requirements <json|@file>', 'Replace the privacy requirements (routing profiles only): inline JSON or @path')
    .option('--clear-privacy-requirements', 'Remove the privacy requirements')
    .option('--trace-content', 'Capture the text of the routing/judge calls made with this profile (routing profiles only, needs trace:capture; off by default)')
    .option('--no-trace-content', 'Stop capturing text for this profile')
    .option('--rule <index>', 'Guardrail rule to change with --request-scope (0-based index, security profiles only)')
    .option('--request-scope <scope>', "Which text of a request --rule checks (security profiles only): user (the user's text only), new (all new text, default) or conversation")
    .option('--injection-scope <scope>', 'Which text the injection detection checks (security profiles only): user, new (default) or conversation')
    .option('--json', 'Output raw JSON')
    .addHelpText('after', `
Examples:
  routerly profiles update 8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31 --ranking-algorithm default
  routerly profiles update 8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31 --selector weighted-random
  routerly profiles update 8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31 --fallback-strategy retry-after-cooldown
  routerly profiles update 8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31 --label "Renamed" --json
  routerly profiles update 8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31 --call-config @call-config.json
  routerly profiles update 8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31 --clear-call-config
  routerly profiles update 8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31 --fixed-effort on
  routerly profiles update 8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31 --privacy-requirements '{"regions":["us"],"noTraining":true}'
  routerly profiles update 8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31 --clear-privacy-requirements
  routerly profiles update 8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31 --rule 0 --request-scope conversation --injection-scope user
`)
    .action(async (id: string, opts: { label?: string; rankingAlgorithm?: string; selector?: string; fallbackStrategy?: string; callConfig?: string; clearCallConfig?: boolean; fixedEffort?: string; traceContent?: boolean; privacyRequirements?: string; clearPrivacyRequirements?: boolean; json?: boolean } & RankingDecisionOpts & ScopeOpts) => {
      try {
        const changesScope = opts.requestScope !== undefined || opts.injectionScope !== undefined;
        if ((opts.rule !== undefined) !== (opts.requestScope !== undefined)) fail('Error: --rule and --request-scope go together.');
        if (opts.privacyRequirements !== undefined && opts.clearPrivacyRequirements) fail('Error: --privacy-requirements and --clear-privacy-requirements are mutually exclusive.');
        if (opts.callConfig !== undefined && opts.clearCallConfig) fail('Error: --call-config and --clear-call-config are mutually exclusive.');
        if (opts.fixedEffort !== undefined && opts.clearCallConfig) fail('Error: --fixed-effort and --clear-call-config are mutually exclusive.');
        const fixedEffort = opts.fixedEffort !== undefined ? parseFixedEffort(opts.fixedEffort) : undefined;
        if (opts.label === undefined && opts.rankingAlgorithm === undefined && opts.selector === undefined && opts.fallbackStrategy === undefined && opts.callConfig === undefined && !opts.clearCallConfig && opts.fixedEffort === undefined && opts.traceContent === undefined
          && opts.privacyRequirements === undefined && !opts.clearPrivacyRequirements && opts.rankingModel === undefined && opts.rankingFallbackModels === undefined && opts.rankingTimeoutMs === undefined && opts.rankingMinConfidence === undefined && !changesScope) {
          fail('Error: provide --label, --ranking-algorithm, --selector, --fallback-strategy, --call-config, --clear-call-config, --fixed-effort, --privacy-requirements and/or --clear-privacy-requirements (or --trace-content, --injection-scope, --rule with --request-scope).');
        }
        // PATCH replaces `guardrails` whole: send the saved one back with only the scopes changed.
        let guardrails: GuardrailConfig | undefined;
        if (changesScope) {
          const saved = (await fetchProfiles()).find(p => p.id === id);
          if (!saved) fail(`Profile "${id}" not found. Run \`routerly profiles list\` to see available profiles.`);
          if (saved.kind !== 'security') fail(`Error: --request-scope and --injection-scope apply to security profiles only; "${id}" has kind ${saved.kind}.`);
          try {
            guardrails = applyGuardrailScopes(saved.guardrails, opts);
          } catch (err) {
            fail(`Error: ${(err as Error).message}`);
          }
        }
        let rankingDecision: RankingDecisionConfig | undefined;
        if (opts.rankingModel !== undefined || opts.rankingFallbackModels !== undefined || opts.rankingTimeoutMs !== undefined || opts.rankingMinConfidence !== undefined) {
          // Reserves or timeout alone edit the stored settings: read the profile first.
          const current = opts.rankingModel === undefined ? (await api<Profile[]>('GET', '/api/profiles?kind=routing')).find(p => p.id === id) : undefined;
          rankingDecision = rankingDecisionBody(opts, current?.kind === 'routing' ? current.rankingDecision : undefined);
        }
        let callConfig = opts.clearCallConfig ? null : opts.callConfig !== undefined ? readCallConfigArg(opts.callConfig) : undefined;
        let fixedEffortLines: string[] = [];
        const fromJson = isConfigObject(callConfig) && 'fixedEffortPerTask' in callConfig;
        // The saved config is what --fixed-effort alone edits, and tells a first enable from a replacement: read only when needed.
        const needsSaved = fixedEffort === undefined ? isConfigObject(callConfig) && callConfig.enabled === true && !fromJson : callConfig === undefined;
        if (fixedEffort !== undefined || needsSaved) {
          const saved = needsSaved ? (await api<Profile[]>('GET', '/api/profiles?kind=routing')).find(p => p.id === id) : undefined;
          const savedConfig = saved?.kind === 'routing' ? saved.callConfig : undefined;
          if (callConfig === undefined) {
            if (!savedConfig) fail('Error: This profile has no call configuration: add --call-config.');
            callConfig = structuredClone(savedConfig);
          }
          if (isConfigObject(callConfig)) fixedEffortLines = applyFixedEffort(callConfig, { flag: fixedEffort, hadSaved: !needsSaved || savedConfig !== undefined, fromJson });
        }
        const privacyRequirements = opts.clearPrivacyRequirements ? null : opts.privacyRequirements !== undefined ? readPrivacyArg(opts.privacyRequirements, 'privacy requirements') : undefined;
        const profile = await api<Profile>('PATCH', `/api/profiles/${encodeURIComponent(id)}`, {
          ...(opts.label !== undefined ? { label: opts.label } : {}),
          ...(opts.rankingAlgorithm !== undefined ? { rankingAlgorithm: opts.rankingAlgorithm } : {}),
          ...(rankingDecision ? { rankingDecision } : {}),
          ...(opts.selector !== undefined ? { selector: opts.selector } : {}),
          ...(opts.fallbackStrategy !== undefined ? { fallbackStrategy: opts.fallbackStrategy } : {}),
          ...(callConfig !== undefined ? { callConfig } : {}),
          ...(privacyRequirements !== undefined ? { privacyRequirements } : {}),
          ...(opts.traceContent !== undefined ? { traceContent: opts.traceContent } : {}),
          ...(guardrails ? { guardrails } : {}),
        });
        warnIfAbort(opts.fallbackStrategy);
        if (opts.injectionScope !== undefined && !guardrails?.detectInjection) console.error(chalk.yellow(INJECTION_OFF_WARNING));
        if (opts.json) {
          console.log(JSON.stringify(profile, null, 2));
          return;
        }
        console.log(chalk.green(`✓ Updated ${profile.kind} profile "${profile.label}" (version ${profile.version})`));
        for (const l of fixedEffortLines) console.log(l);
      } catch (err) {
        handleError(err);
      }
    });

  // ── profiles policy (ROUT-1216) ─────────────────────────────────────────────
  const policyCmd = cmd.command('policy')
    .description('Enable or disable a policy on a user routing profile');

  policyCmd.command('enable <profile> <type>')
    .description('Enable a policy on a user routing profile (adds it if not present)')
    .option('--config <json>', 'Policy-specific configuration as JSON; inertia, window-pacing and quota-throttle are checked field by field')
    .addHelpText('after', `
inertia config: mode always|savings (required), ttlMinutes 1-60, fullStrengthTokens 1000-1000000, expectedCalls 1-100. Unknown keys are rejected.
window-pacing config (all optional): kinds, gain 0.1-10, nearReset 0-1, nearResetBoost 1-5, minElapsed 0-0.5. Unknown keys are rejected.
quota-throttle config (all optional): dayCap, nightCap, weekendCap, weeklyCap 0-100 percent, soft and hard 0-1 (soft below hard), rateControl, rmax 1.1-10, rateFloor, floorMargin 0-50,
  lookbackSession 0.1-5, lookbackLong 0.5-72, minSpan 0.05-5 (hours), holdUp 0-7200 seconds, nightStart and nightEnd 0-23, timezone, kinds. Unknown keys are rejected.
The same validators as the API run before the write: an invalid config exits 1 with a per-field message.

Policy types: ${ROUTING_POLICY_TYPES.join(', ')}

Examples:
  routerly profiles policy enable 8f2c1d64 quota-throttle --config '{"dayCap":80,"weeklyCap":90}'
  routerly profiles policy enable 8f2c1d64 inertia --config '{"mode":"always"}'
  routerly profiles policy enable 8f2c1d64 inertia --config '{"mode":"savings","expectedCalls":3}'
  routerly profiles policy enable 8f2c1d64 llm --config '{"model":"team/judge"}'
  routerly profiles policy enable 8f2c1d64 health
  routerly profiles policy disable 8f2c1d64 llm
`)
    .action(async (profileId: string, type: string, opts: { config?: string }) => {
      try {
        if (!(ROUTING_POLICY_TYPES as readonly string[]).includes(type)) {
          console.error(chalk.red(`Unknown policy type "${type}". Valid: ${ROUTING_POLICY_TYPES.join(', ')}`));
          process.exit(1);
        }
        const profile = await resolvePolicyProfile(profileId);
        const policies = updatePolicyList(profile.policies, type, true, opts.config);
        const saved = await api<Profile>('PATCH', `/api/profiles/${encodeURIComponent(profileId)}`, { policies });
        console.log(chalk.green(`✓ Policy "${type}" enabled for profile "${saved.label}" (version ${saved.version}).`));
      } catch (err) {
        handleError(err);
      }
    });

  policyCmd.command('disable <profile> <type>')
    .description('Disable a policy on a user routing profile (keeps its settings)')
    .action(async (profileId: string, type: string) => {
      try {
        const profile = await resolvePolicyProfile(profileId);
        const policies = updatePolicyList(profile.policies, type, false);
        if (!policies) {
          console.log(chalk.yellow(`Policy "${type}" is not configured for profile "${profileId}".`));
          return;
        }
        const saved = await api<Profile>('PATCH', `/api/profiles/${encodeURIComponent(profileId)}`, { policies });
        console.log(chalk.green(`✓ Policy "${type}" disabled for profile "${saved.label}" (version ${saved.version}).`));
      } catch (err) {
        handleError(err);
      }
    });

  // ── profiles clone ───────────────────────────────────────────────────────────
  cmd.command('clone <baseId>')
    .description('Clone a profile of any kind into a new user profile')
    .requiredOption('--label <label>', 'Label for the new profile')
    .option('--json', 'Output raw JSON')
    .addHelpText('after', `
Examples:
  routerly profiles clone auto --label "My Routing"
  routerly profiles clone optimizer-aggressive --label "My Optimizers"
`)
    .action(async (baseId: string, opts: { label: string; json?: boolean }) => {
      try {
        const profile = await api<Profile>('POST', '/api/profiles/clone', { baseId, label: opts.label });
        if (opts.json) {
          console.log(JSON.stringify(profile, null, 2));
          return;
        }
        console.log(chalk.green(`✓ Cloned ${profile.kind} profile "${baseId}" -> ${profile.id}`));
      } catch (err) {
        handleError(err);
      }
    });

  // ── profiles delete ──────────────────────────────────────────────────────────
  cmd.command('delete <id>')
    .description('Delete a user profile (built-ins cannot be deleted)')
    .addHelpText('after', `
Examples:
  routerly profiles delete 8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31
`)
    .action(async (id: string) => {
      try {
        await api<void>('DELETE', `/api/profiles/${encodeURIComponent(id)}`);
        console.log(chalk.green(`✓ Profile "${id}" deleted`));
      } catch (err) {
        if (err instanceof ApiError && (err.code ?? err.message) === 'profile_in_use') {
          fail(`Cannot delete "${id}": it is still assigned to a router.`);
        }
        handleError(err);
      }
    });

  // ── profiles set ─────────────────────────────────────────────────────────────
  cmd.command('set <router> <kind> [profileId]')
    .description('Assign a profile of one kind to a router, or set it to no profile or back to custom')
    .option('--none', 'Profile mode with no profile (optimizer and security): nothing is applied')
    .option('--custom', 'Back to the router inline (custom) config')
    .option('--json', 'Output raw JSON')
    .addHelpText('after', `
Examples:
  routerly profiles set my-api routing auto
  routerly profiles set my-api optimizer optimizer-aggressive
  routerly profiles set my-api security --none      # no profile: no guardrail, no PII policy
  routerly profiles set my-api optimizer --custom   # back to the router's own optimizer steps

A routing profile chooses among models: assign it to a router or a passthrough. An orchestrator
refuses it and orders its candidates with its own policies (routerly router routing ...).
`)
    .action(async (nameOrId: string, kindArg: string, profileId: string | undefined, opts: { none?: boolean; custom?: boolean; json?: boolean }) => {
      try {
        const kind = parseKind(kindArg);
        if (Number(Boolean(opts.none)) + Number(Boolean(opts.custom)) + Number(Boolean(profileId)) !== 1) {
          fail('Error: provide exactly one of a profileId, --none or --custom.');
        }
        if (opts.none && kind === 'routing') {
          fail('Error: a routing profile always applies: use --custom or a profileId.');
        }
        const router = await resolveRouter(nameOrId);
        const result = await routerWrite<RouterConfig>('PUT', router, '/profiles', {
          [kind]: opts.none ? null : opts.custom ? { mode: 'custom' } : profileId,
        });
        // ROUT-923/924: a bound profile saved on a switched-off router acts only once the switch is on. --none applies nothing, so no warning.
        if (!opts.none && kind !== 'routing') warnIfFeatureOff(router, kind === 'security' ? 'security' : 'optimizers');
        printRoutingWarnings(result?.routingWarnings, 'stderr');
        if (opts.json) {
          console.log(JSON.stringify(result, null, 2));
          return;
        }
        const what = opts.none ? 'set to none' : opts.custom ? 'set to custom' : `set to "${profileId}"`;
        console.log(chalk.green(`✓ ${kind} profile ${what} on router "${router.name}"`));
      } catch (err) {
        failWithCode(err, opts.json);
      }
    });

  // ── profiles get ─────────────────────────────────────────────────────────────
  cmd.command('get <router>')
    .description('Show which profile each kind is bound to for a router')
    .option('--json', 'Output raw JSON')
    .addHelpText('after', `
Examples:
  routerly profiles get my-api
  routerly profiles get my-api --json
`)
    .action(async (nameOrId: string, opts: { json?: boolean }) => {
      try {
        const router = await resolveRouter(nameOrId);
        // Three states: absent = custom (null in the output), an id, or 'none' (profile mode, no profile).
        const bound: Record<string, string | null> = {};
        for (const kind of KINDS) {
          const id = router[ROUTER_FIELD[kind]];
          bound[kind] = id === null ? 'none' : (id ?? null);
        }
        if (opts.json) {
          console.log(JSON.stringify(bound, null, 2));
          return;
        }
        const table = new Table({ head: ['Kind', 'Profile'].map(h => chalk.cyan(h)) });
        for (const kind of KINDS) table.push([kind, bound[kind] === 'none' ? chalk.gray('none') : (bound[kind] ?? chalk.gray('custom'))]);
        console.log(table.toString());
      } catch (err) {
        handleError(err);
      }
    });

  return cmd;
}
