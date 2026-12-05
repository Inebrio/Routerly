/**
 * The ladder: one factor per rung. Every routed rung starts from a router with every switch explicitly off
 * and changes one thing; its reference is the direct run with the same prompts and the same pause.
 */

export const TASK = 'Read the files of this repository, find the bug in tokenize() of src/parser.js and explain the fix in two sentences. Do not edit any file.';
export const FOLLOW_UPS = [
  'Which other function depends on tokenize()? Answer in one sentence after checking the code.',
  'Write, as text only, a test case that would have caught the bug.',
];

const SHAPES = { task: [TASK], conversation: [TASK, ...FOLLOW_UPS] };

/** Optimizers measured one at a time. Those that move the prefix are also measured with cache rewrites allowed. */
export const OPTIMIZERS = ['session-dedup', 'ccr', 'rtk', 'caveman', 'headroom', 'json-table'];
const MOVES_PREFIX = ['session-dedup', 'ccr', 'headroom'];

export const DEFAULT_POLICIES = [
  { type: 'health', enabled: true, config: {} },
  { type: 'context', enabled: true, config: {} },
  { type: 'cheapest', enabled: true, config: {} },
];

/** The inertia policy (prefer the model that still holds the conversation in cache); absent on older instances. */
const INERTIA = { type: 'inertia', enabled: true, config: {} };

/** A router with every switch off, written explicitly so a default of the instance cannot turn one on. */
export const OFF = {
  policies: [],
  optimizersEnabled: false,
  optimizers: null,
  compactor: null,
  callConfig: null,
  keepModelInToolLoop: false,
  allowCacheRewrites: false,
  allowCostlierModels: false,
  quotaLastResort: false,
};

const optimizerSettings = (id) => ({ optimizersEnabled: true, optimizers: { steps: [{ id, enabled: true }] } });

/**
 * @param {{ effort: string, policies: object[] }} options
 * Rung fields: `needs` counts the Claude models, `gemma` asks for the non-Claude model, `optimizer` for an
 * installed optimizer, `perTurn` switches the router model before each turn, `gapBeforeTurn` pauses.
 */
export function buildLadder({ effort = 'low', policies = DEFAULT_POLICIES } = {}) {
  const direct = (id, shape, factor, extra = {}) => ({ id, via: 'direct', shape, factor, reference: id, needs: 1, ...extra });
  const routed = (id, factor, extra = {}) => ({ id, via: 'routerly', shape: 'task', reference: 'direct-task', factor, needs: 1, settings: {}, ...extra });
  const level = { effort };

  const multi = [2, 3].flatMap((n) => [false, true].flatMap((keep) => [false, true].map((inertia) => routed(
    `models-${n}${keep ? '-keep' : ''}${inertia ? '-inertia' : ''}`,
    `${n} Claude models, keepModelInToolLoop ${keep ? 'on' : 'off'}, inertia ${inertia ? 'on' : 'off'}`,
    {
      shape: 'conversation', reference: 'direct-conversation', needs: n,
      settings: { keepModelInToolLoop: keep, policies: inertia ? [...policies, INERTIA] : policies },
      ...(inertia ? { policy: INERTIA.type } : {}),
    },
  ))));

  // Turn 1 Claude, turn 2 the other model, turn 3 Claude again: is the Claude cache still there?
  const alternation = (id, reference, factor, extra = {}) => routed(id, factor, {
    shape: 'conversation', reference, gemma: true, perTurn: ['claude', 'gemma', 'claude'], ...extra,
  });

  return [
    direct('direct-task', 'task', 'Claude Code straight to the provider, one task'),
    routed('router-off', 'router with one model, every setting off'),
    routed('call-settings', `call settings: effort forced to ${effort}`, {
      settings: { callConfig: { enabled: true, clientValues: { effort: 'override' }, tiers: { low: level, medium: level, high: level }, policies: [{ type: 'tokens', enabled: true }] } },
    }),
    ...OPTIMIZERS.map((id) => routed(`optimizer-${id}`, `optimizer ${id} alone`, { optimizer: id, settings: optimizerSettings(id) })),
    ...MOVES_PREFIX.map((id) => routed(`optimizer-${id}-rewrites`, `optimizer ${id} alone, cache rewrites allowed`, {
      optimizer: id, settings: { ...optimizerSettings(id), allowCacheRewrites: true },
    })),
    routed('compactor', 'compactor: clear old tool results', {
      settings: { compactor: { enabled: true, mode: 'always', policies: [{ id: 'clear-tool-results', enabled: true, keep: 1 }] } },
    }),
    direct('direct-conversation', 'conversation', 'Claude Code straight to the provider, three turns'),
    ...multi,
    alternation('alternate-within', 'direct-conversation', 'Claude, other model, Claude, within the cache lifetime'),
    // Last, since the pause lets every cache expire.
    direct('direct-conversation-gap', 'conversation', 'direct, three turns with a pause before the third', { gapBeforeTurn: 2 }),
    alternation('alternate-beyond', 'direct-conversation-gap', 'Claude, other model, pause beyond the cache lifetime, Claude', { gapBeforeTurn: 2 }),
  ].map((rung) => ({ ...rung, prompts: SHAPES[rung.shape] }));
}

/** The rungs named by `only` (ids or `prefix*`), each with the reference it is compared with. */
export function selectRungs(ladder, only) {
  if (!only?.length) return ladder;
  const matches = (id, pattern) => (pattern.endsWith('*') ? id.startsWith(pattern.slice(0, -1)) : id === pattern);
  for (const pattern of only) {
    if (!ladder.some((r) => matches(r.id, pattern))) throw new Error(`unknown rung "${pattern}" (list them with --list)`);
  }
  const wanted = ladder.filter((r) => only.some((p) => matches(r.id, p)));
  const ids = new Set(wanted.flatMap((r) => [r.id, r.reference]));
  return ladder.filter((r) => ids.has(r.id));
}
