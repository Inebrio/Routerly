import type {
  OptimizerProfile,
  PiiEntity,
  Profile,
  ProfileKind,
  RoutingPolicy,
  RoutingProfile,
  SecurityProfile,
} from '@routerly/shared';

/**
 * Built-in profile presets, for all three profile kinds.
 *
 * These are code constants, never persisted to profiles.json and never
 * written through writeConfig(). Users customize a preset by cloning it
 * into a profiles.json overlay, not by mutating these objects. Because they
 * are code, a Routerly release can improve a preset and every router bound
 * to it picks the improvement up.
 */

function policies(...types: RoutingPolicy['type'][]): RoutingPolicy[] {
  return types.map(type => ({ type, enabled: true }));
}

// ponytail: presets are code constants, never persisted; clone-to-customize handles edits
const ROUTING_PRESETS = Object.freeze([
  Object.freeze({
    id: 'auto',
    kind: 'routing',
    version: 1,
    label: 'Auto',
    policies: policies('health', 'performance', 'cheapest', 'capability'),
    selector: 'argmax',
    fallbackStrategy: 'next-best',
    builtin: true,
  }),
  Object.freeze({
    id: 'cheap',
    kind: 'routing',
    version: 1,
    label: 'Cheap',
    policies: policies('cheapest', 'budget-remaining', 'health'),
    selector: 'argmax',
    fallbackStrategy: 'next-best',
    builtin: true,
  }),
  Object.freeze({
    id: 'fast',
    kind: 'routing',
    version: 1,
    label: 'Fast',
    policies: policies('performance', 'health'),
    selector: 'argmax',
    fallbackStrategy: 'retry-after-cooldown',
    builtin: true,
  }),
  Object.freeze({
    id: 'coding',
    kind: 'routing',
    version: 1,
    label: 'Coding',
    policies: policies('capability', 'model-preference', 'performance', 'health'),
    selector: 'argmax',
    fallbackStrategy: 'next-best',
    builtin: true,
  }),
]) as readonly RoutingProfile[];

/**
 * Optimizer presets grouped by reversibility class (see optimizers/README.md):
 * lossless = session-dedup, headroom; recoverable = ccr, rtk; lossy =
 * relevance, caveman, llmlingua-2. The three tiers are cumulative, so moving
 * up a tier only ever adds steps.
 */
const OPTIMIZER_PRESETS = Object.freeze([
  Object.freeze({
    id: 'optimizer-safe',
    kind: 'optimizer',
    version: 1,
    label: 'Safe',
    optimizers: {
      steps: [
        { id: 'session-dedup', enabled: true },
        { id: 'headroom', enabled: true },
      ],
    },
    builtin: true,
  }),
  Object.freeze({
    id: 'optimizer-balanced',
    kind: 'optimizer',
    version: 1,
    label: 'Balanced',
    optimizers: {
      steps: [
        { id: 'session-dedup', enabled: true },
        { id: 'headroom', enabled: true },
        { id: 'ccr', enabled: true },
        { id: 'rtk', enabled: true },
      ],
    },
    builtin: true,
  }),
  Object.freeze({
    id: 'optimizer-aggressive',
    kind: 'optimizer',
    version: 1,
    label: 'Aggressive',
    optimizers: {
      steps: [
        { id: 'session-dedup', enabled: true },
        { id: 'headroom', enabled: true },
        { id: 'ccr', enabled: true },
        { id: 'rtk', enabled: true },
        { id: 'relevance', enabled: true },
        { id: 'llmlingua-2', enabled: true },
      ],
    },
    builtin: true,
  }),
]) as readonly OptimizerProfile[];

/**
 * Security presets (ROUT-880). They are composed only of existing policies that
 * need no judge model, so they work on any router the moment they are picked:
 * built-in prompt-injection detection and PII scrubbing. Guardrail rules of type
 * regex/semantic/topic/moderation depend on the operator's patterns or models and
 * are never preset. No router gets one unless it is explicitly assigned.
 */
const ALL_PII: PiiEntity[] = ['EMAIL', 'PHONE', 'CREDIT_CARD', 'SSN', 'IBAN'];
const securityPreset = (
  id: string,
  label: string,
  detectInjection: boolean,
  pii: SecurityProfile['pii']['policies'],
): SecurityProfile => ({
  id, kind: 'security', version: 1, label, builtin: true,
  guardrails: { ...(detectInjection ? { detectInjection } : {}), rules: [] },
  pii: { policies: pii },
});
const SECURITY_PRESETS = Object.freeze([
  securityPreset('security-injection', 'Injection shield', true, []),
  securityPreset('security-pii', 'PII redaction', false, [{ enabled: true, entities: ALL_PII, target: 'both', mode: 'redact' }]),
  securityPreset('security-pii-reversible', 'PII masking (reversible)', false, [{ enabled: true, entities: ALL_PII, target: 'request', mode: 'reversible' }]),
  securityPreset('security-complete', 'Complete protection', true, [{ enabled: true, entities: ALL_PII, target: 'both', mode: 'redact' }]),
].map(p => Object.freeze(p))) as readonly SecurityProfile[];

/**
 * Routing, optimizer and security presets. A security preset is never a default:
 * "No security" is `securityProfileId: null` on the router, and a router created
 * without one stays without guardrails and PII policy.
 */
export const BUILTIN_PROFILES: readonly Profile[] = Object.freeze([...ROUTING_PRESETS, ...OPTIMIZER_PRESETS, ...SECURITY_PRESETS]);

/**
 * Presets that shipped in earlier versions and are no longer offered. They stay
 * resolvable so a router still pointing at one keeps routing exactly as before,
 * but they are not listed and cannot be picked or cloned from the UI.
 *
 * `balanced` is byte-identical to `auto`, which replaced it; routers referencing
 * it are rewritten to `auto` by the routing module's migration. `offline` has no
 * equivalent among the current presets, so it survives here untouched.
 */
export const LEGACY_BUILTIN_PROFILES: readonly Profile[] = Object.freeze([
  Object.freeze({
    id: 'balanced',
    kind: 'routing',
    version: 1,
    label: 'Balanced',
    policies: policies('health', 'performance', 'cheapest', 'capability'),
    selector: 'argmax',
    fallbackStrategy: 'next-best',
    builtin: true,
  }),
  Object.freeze({
    id: 'offline',
    kind: 'routing',
    version: 1,
    label: 'Offline',
    policies: policies('health', 'cheapest', 'fairness'),
    selector: 'argmax',
    fallbackStrategy: 'abort',
    builtin: true,
  }),
]) as readonly Profile[];

/**
 * The preset a router falls back to when it has neither a profile nor custom
 * config of that kind. Security has no entry on purpose (presets exist but are opt-in): a router with no
 * security profile runs with no guardrails and no PII policy, which is the only
 * safe default for a router that must not alter a request it was not told to.
 */
export const DEFAULT_PROFILE_ID: { routing: string; optimizer: string } = {
  routing: 'auto',
  optimizer: 'optimizer-safe',
};

/** Resolves a preset by id, current or legacy. Legacy ids resolve but are never listed. */
export function getBuiltin(id: string): Profile | undefined {
  return BUILTIN_PROFILES.find(p => p.id === id) ?? LEGACY_BUILTIN_PROFILES.find(p => p.id === id);
}

/** The presets offered for a kind. Legacy presets are deliberately excluded. */
export function listBuiltins(kind: ProfileKind): readonly Profile[] {
  return BUILTIN_PROFILES.filter(p => p.kind === kind);
}
