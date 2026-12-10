/**
 * Experiments (T70): an A/B test that sits above routers.
 *
 * A client points at the experiment's own token instead of a router token.
 * The experiment picks one of its variants per request, each variant being an
 * existing router with its whole configuration, and the rest of the pipeline
 * runs exactly as if the client had used that router's token. Cost and usage
 * stay attributed to the chosen router; the usage record additionally carries
 * the experiment and variant it came from.
 *
 * Nothing here touches the wire: no header selects a variant and no payload
 * field is added, so a client only ever changes its base URL and key.
 */

import type { RouterToken } from './config.js';

/** How the experiment picks a variant for a request. */
export const EXPERIMENT_ROTATIONS = ['sticky', 'weighted', 'round-robin'] as const;

export type ExperimentRotation = (typeof EXPERIMENT_ROTATIONS)[number];

/**
 * Why the rotation drew the variant a call ran on (ROUT-1304), stored on the usage record as `experimentPick`:
 * `only_variant` one usable variant, nothing to draw; `round_robin` the cursor's turn; `weighted_draw` a draw by
 * weight (`weighted`, or `sticky` with nothing to remember); `sticky_kept` the caller's remembered variant;
 * `sticky_first_draw` the caller's first call, drawn by weight and now remembered; `sticky_no_key` the request
 * carried nothing stable to key on, drawn by weight and not remembered.
 */
export const EXPERIMENT_PICK_REASONS = ['only_variant', 'round_robin', 'weighted_draw', 'sticky_kept', 'sticky_first_draw', 'sticky_no_key'] as const;

export type ExperimentPickReason = (typeof EXPERIMENT_PICK_REASONS)[number];

/**
 * What identifies "the same caller" for `sticky` rotation, without reading a
 * custom header or adding a payload field.
 *
 * `auto` uses the standard `user` field when the client sends it (the same
 * field usage records store as `endUserId`) and otherwise falls back to a
 * stable hash of the conversation prefix combined with the caller's IP and
 * user agent.
 * The narrower values pin one source, for a deployment that knows its clients.
 */
export const STICKY_KEYS = ['auto', 'end-user', 'conversation', 'client'] as const;

export type ExperimentStickyKey = (typeof STICKY_KEYS)[number];

export interface ExperimentRotationMeta {
  label: string;
  /** One line, written for the person choosing between the three. */
  description: string;
}

/**
 * Single source of truth for how each rotation is named and explained, so the
 * dashboard and the CLI cannot describe the same strategy differently.
 */
export const ROTATION_CATALOG: Record<ExperimentRotation, ExperimentRotationMeta> = {
  sticky: {
    label: 'Sticky per session',
    description: 'The same caller keeps the same variant for the whole conversation, so a multi-turn session is never split across variants.',
  },
  weighted: {
    label: 'Random with weights',
    description: 'Every request draws a variant independently, with the share of traffic each variant declares.',
  },
  'round-robin': {
    label: 'Round robin',
    description: 'Requests alternate between variants in order, giving an even split without randomness.',
  },
};

/** Same purpose as ROTATION_CATALOG, for the value that only `sticky` reads. */
export const STICKY_KEY_CATALOG: Record<ExperimentStickyKey, ExperimentRotationMeta> = {
  auto: {
    label: 'Automatic',
    description: 'Uses the standard `user` field when the client sends it, and otherwise a stable fingerprint of the conversation, IP and user agent.',
  },
  'end-user': {
    label: 'End user',
    description: 'Pins on the standard `user` field only. A call that omits it gets a random variant.',
  },
  conversation: {
    label: 'Conversation',
    description: 'Pins on the conversation itself, so each new thread can land on a different variant.',
  },
  client: {
    label: 'Client',
    description: 'Pins on the calling machine (IP and user agent), so one client always sees one variant.',
  },
};

export function rotationLabel(rotation: ExperimentRotation): string {
  return ROTATION_CATALOG[rotation].label;
}

export function rotationDescription(rotation: ExperimentRotation): string {
  return ROTATION_CATALOG[rotation].description;
}

/** One arm of the test: an existing router, taken whole. */
export interface ExperimentVariant {
  id: string;
  /** The router this variant routes to. */
  routerId: string;
  /** Display name for the arm. Absent means the router's own name is shown. */
  name?: string;
  /**
   * Share of traffic for `weighted` rotation. Any positive numbers work: they
   * are normalised against their own sum, so 1/1 and 50/50 mean the same
   * thing. Ignored by the other two rotations.
   */
  weight?: number;
}

/**
 * Optional quality scoring: a model reads the answer each variant produced and
 * scores it against the criteria the experiment declares. Off unless enabled,
 * and sampled, because every judged call is an extra model call.
 */
export interface ExperimentJudge {
  enabled: boolean;
  /** Model that does the scoring. */
  modelId: string;
  /** What the judge scores, one line each. Free text: they go into its prompt. */
  criteria: string[];
  /** Fraction of the experiment's calls to score, `0`–`1`. */
  sampleRate: number;
}

/** Calls per variant below which the dashboard calls the sample insufficient. */
export const DEFAULT_MIN_SAMPLES_PER_VARIANT = 30;

/**
 * Running total of the judge's verdicts on one variant. Kept as a tally rather
 * than one row per judged call: the average is all the comparison needs, and a
 * tally cannot grow without bound.
 */
export interface ExperimentJudgeTally {
  /** Answers scored so far. */
  count: number;
  /** Sum of the scores, each `0`–`10`. Divide by `count` for the average. */
  totalScore: number;
  /** When the last verdict landed. */
  lastAt: string; // ISO 8601
}

export interface ExperimentConfig {
  id: string;
  name: string;
  description?: string;
  rotation: ExperimentRotation;
  /** Only meaningful for `sticky` rotation. Defaults to `auto`. */
  stickyKey?: ExperimentStickyKey;
  variants: ExperimentVariant[];
  /**
   * The experiment's own tokens, same shape and same plaintext storage as a
   * router's: the proxy compares an incoming bearer against both sets, so a
   * client cannot tell the difference between calling a router and calling a
   * test.
   */
  tokens: RouterToken[];
  /** Quality scoring, off when absent. */
  judge?: ExperimentJudge;
  /** Judge verdicts accumulated per variant id. Absent until the judge scores its first answer. */
  judgeScores?: Record<string, ExperimentJudgeTally>;
  /** Overrides DEFAULT_MIN_SAMPLES_PER_VARIANT for this experiment. */
  minSamplesPerVariant?: number;
  createdAt: string; // ISO 8601
}

/**
 * Share of traffic each variant gets under `weighted` rotation, as fractions
 * summing to 1, in the order the variants are declared.
 *
 * A missing weight counts as 1, so a test that never sets weights splits
 * evenly. All-zero weights fall back to an even split too, rather than
 * dividing by zero and sending everything nowhere.
 */
export function variantShares(variants: ExperimentVariant[]): number[] {
  if (variants.length === 0) return [];
  const weights = variants.map(v => (typeof v.weight === 'number' && v.weight > 0 ? v.weight : v.weight === undefined ? 1 : 0));
  const total = weights.reduce((s, w) => s + w, 0);
  if (total <= 0) return variants.map(() => 1 / variants.length);
  return weights.map(w => w / total);
}

/** What one arm of the experiment cost, how fast it was, and how good it looked. */
export interface ExperimentVariantMetrics {
  variantId: string;
  routerId: string;
  /** The variant's display name, or the router's when the variant has none. */
  name?: string;
  calls: number;
  errors: number;
  /** `errors / calls`, `0` when the variant never ran. */
  errorRate: number;
  /** USD across every call of this variant. */
  cost: number;
  avgCostPerCall: number;
  /** Successful calls of this variant included in a subscription (ROUT-1338); `cost` still sums what was stored. */
  subscriptionCalls: number;
  /** The variant has successful calls and all are included in a subscription. */
  subscriptionOnly: boolean;
  inputTokens: number;
  outputTokens: number;
  avgLatencyMs: number;
  /** 95th percentile latency: what the slow calls actually cost the user. */
  p95LatencyMs: number;
  /** Average time to first token, over the streamed calls only. Absent when none streamed. */
  avgTtftMs?: number;
  /** Average time to the first chunk of the answer, over the streamed calls that sent one. Absent when none did. */
  avgAnswerTtftMs?: number;
  /**
   * Answers the judge scored, `0` when the judge is off. Read from the running
   * tally on the experiment, so unlike every other figure here it covers the
   * experiment's whole life rather than the requested window.
   */
  judgedCalls: number;
  /** Mean judge score, `0`–`10`, over `judgedCalls`. Absent until the judge scores an answer. */
  avgScore?: number;
  /** `calls >= minSamplesPerVariant`: below it, the numbers are noise. */
  enoughSamples: boolean;
}

/** The whole comparison, one entry per variant, plus whether it can be read yet. */
export interface ExperimentMetrics {
  experimentId: string;
  minSamplesPerVariant: number;
  totalCalls: number;
  /** Records of the window that belong to the experiment but do not enter `totalCalls`:
   * non-chat request types and the gateway's own overhead calls. Any callType counts here. */
  uncountedRecords: number;
  /** Successful calls of the experiment included in a subscription (ROUT-1338). */
  subscriptionCalls: number;
  /** The experiment has successful calls and all are included in a subscription. */
  subscriptionOnly: boolean;
  variants: ExperimentVariantMetrics[];
  /** Every variant reached `minSamplesPerVariant`. Until then the comparison is premature. */
  ready: boolean;
}
