/**
 * The ladder, as data: one factor per step. Every routed step starts from a router with every switch explicitly
 * off and changes one thing; its reference is the direct run with the same prompts and the same pause.
 */

export const TASK = 'Read the files of this repository, find the bug in tokenize() of src/parser.js and explain the fix in two sentences. Do not edit any file.';
export const FOLLOW_UPS = [
  'Which other function depends on tokenize()? Answer in one sentence after checking the code.',
  'Write, as text only, a test case that would have caught the bug.',
];

// Two turns at least: what the second turn does to the first is where caches have broken before.
const SHAPES = { conversation: [TASK, FOLLOW_UPS[0]], alternation: [TASK, ...FOLLOW_UPS] };

/** The optimizers of Routerly, for --list; a run takes the list (and what each does to the cache) from the instance. */
export const KNOWN_OPTIMIZERS = [
  ['session-dedup', 'moves-prefix'], ['ccr', 'moves-prefix'], ['rtk', 'tail-only'], ['caveman', 'tail-only'],
  ['headroom', 'moves-prefix'], ['json-table', 'tail-only'], ['relevance', 'moves-prefix'], ['llmlingua-2', 'tail-only'],
].map(([id, cacheSafety]) => ({ id, cacheSafety }));

/** Thresholds set where the default would leave a two-turn task untouched: ccr keeps only the latest turn. */
const THRESHOLDS = { ccr: 1 };

export const DEFAULT_POLICIES = ['context', 'health', 'cheapest', 'performance'].map((type) => ({ type, enabled: true, config: {} }));

/** A router with every switch off, written explicitly so a default of the instance cannot turn one on. */
export const OFF = {
  policies: [],
  optimizersEnabled: false,
  optimizers: null,
  compactor: null,
  callConfig: null,
  keepModelInToolLoop: false,
  inhibitCacheRewrites: false,
  inhibitCostlierModels: false,
  quotaLastResort: false,
};

function optimizerSteps(routed, { id, cacheSafety }) {
  const settings = (inhibitCacheRewrites) => ({
    optimizersEnabled: true,
    optimizers: { steps: [{ id, enabled: true, ...(THRESHOLDS[id] ? { threshold: THRESHOLDS[id] } : {}) }] },
    inhibitCacheRewrites,
  });
  const label = `optimizer ${id}${THRESHOLDS[id] ? ` (threshold ${THRESHOLDS[id]})` : ''} alone`;
  const protectedStep = routed(`optimizer-${id}`, `${label}, cache rewrites inhibited`, { optimizer: id, settings: settings(true) });
  if (cacheSafety !== 'moves-prefix') return [protectedStep];
  return [protectedStep, routed(`optimizer-${id}-rewrites`, `${label}, cache rewrites not inhibited`, { optimizer: id, settings: settings(false) })];
}

/**
 * @param {{ effort?: string, policies?: object[], optimizers?: {id: string, cacheSafety: string}[], inertiaPolicy?: string }} options
 * Step fields: `needs` counts the Claude models, `gemma` asks for the non-Claude model, `perTurn` switches the
 * router model before each turn, `gap` pauses (`short` or `long`) before the third turn.
 */
export function buildLadder({ effort = 'low', policies = DEFAULT_POLICIES, optimizers = KNOWN_OPTIMIZERS, inertiaPolicy } = {}) {
  const direct = (id, shape, factor, extra = {}) => ({ id, arm: 'direct', shape, factor, reference: id, needs: 1, ...extra });
  const routed = (id, factor, extra = {}) => ({ id, arm: 'routerly', shape: 'conversation', reference: 'direct', factor, needs: 1, settings: {}, ...extra });
  const level = { effort };

  const multi = [2, 3].flatMap((n) => [false, true].flatMap((keep) => [false, true].map((inertia) => routed(
    `models-${n}${keep ? '-keep' : ''}${inertia ? '-inertia' : ''}`,
    `${n} Claude models, keepModelInToolLoop ${keep ? 'on' : 'off'}, inertia ${inertia ? 'on' : 'off'}`,
    {
      needs: n,
      settings: { keepModelInToolLoop: keep, policies: inertia && inertiaPolicy ? [...policies, { type: inertiaPolicy, enabled: true, config: {} }] : policies },
      ...(inertia ? { inertia: true } : {}),
    },
  ))));

  // Turn 1 Claude, turn 2 the other model, pause, turn 3 Claude again: is the Claude cache still there?
  const alternation = (suffix, gap, label) => [
    direct(`direct-alternate-${suffix}`, 'alternation', `direct, three turns, ${label} before the third`, { gap }),
    routed(`alternate-${suffix}`, `Claude, non-Claude model, ${label}, Claude`, {
      shape: 'alternation', reference: `direct-alternate-${suffix}`, gemma: true, perTurn: ['claude', 'gemma', 'claude'], gap,
    }),
  ];

  return [
    direct('direct', 'conversation', 'Claude Code straight to the provider, two turns'),
    routed('one-model-off', 'router with one model, every setting off'),
    routed('call-settings', `call settings: effort forced to ${effort}`, {
      callSettings: true,
      settings: { callConfig: { enabled: true, clientValues: { effort: 'override' }, tiers: { low: level, medium: level, high: level }, policies: [{ type: 'tokens', enabled: true }] } },
    }),
    ...optimizers.flatMap((o) => optimizerSteps(routed, o)),
    routed('compactor', 'compactor: clear old tool results', {
      compactor: true,
      settings: { compactor: { enabled: true, mode: 'always', policies: [{ id: 'clear-tool-results', enabled: true, keep: 1 }] } },
    }),
    ...multi,
    // Last, since the long pause lets every cache expire.
    ...alternation('within-ttl', 'short', 'a short pause'),
    ...alternation('over-ttl', 'long', 'a pause beyond the cache lifetime'),
  ].map((step) => ({ ...step, prompts: SHAPES[step.shape] }));
}

/** The steps named by `only` (ids or `prefix*`), each with the direct run it is compared with. */
export function selectSteps(ladder, only) {
  if (!only?.length) return ladder;
  const matches = (id, pattern) => (pattern.endsWith('*') ? id.startsWith(pattern.slice(0, -1)) : id === pattern);
  for (const pattern of only) {
    if (!ladder.some((s) => matches(s.id, pattern))) throw new Error(`unknown step "${pattern}" (list them with --list)`);
  }
  const wanted = ladder.filter((s) => only.some((p) => matches(s.id, p)));
  const ids = new Set(wanted.flatMap((s) => [s.id, s.reference]));
  return ladder.filter((s) => ids.has(s.id));
}
