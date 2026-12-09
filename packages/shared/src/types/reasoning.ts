import type { ModelCapabilities } from './config.js';

/** Reasoning levels a model can default to (`capabilities.thinkingLevel`). */
export const THINKING_LEVELS = ['low', 'medium', 'high'] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

/**
 * What the upstream server declares about a model's reasoning (ROUT-1044). Written only by the
 * Ollama probe (`/api/show`), never accepted on input, never written into `capabilities`.
 * `levels` absent = levels not known (Ollama never declares them; see {@link ollamaThinkingLevels}).
 */
export interface DetectedDefaults {
  thinking: boolean;
  levels?: ThinkingLevel[];
  source: 'ollama';
  /** ISO timestamp of the probe. */
  at: string;
}

/** Why a probe gave no answer: the first three are failures of the whole connection, the others of one model. */
export const DETECT_FAILURES = ['offline', 'timeout', 'unauthorized', 'not_found', 'bad_response'] as const;
export type DetectFailure = (typeof DETECT_FAILURES)[number];

/** Outcome of a reasoning probe run, in the catalog sync summary. */
export interface ReasoningDetectSummary {
  /** Model ids whose detected value was written (new or changed). */
  detected: string[];
  /** Model ids probed with the same answer as before. */
  unchanged: string[];
  /** Model ids not probed or with no answer; their previous detected value is kept. */
  failed: { modelId: string; reason: DetectFailure }[];
}

/**
 * Reasoning levels per Ollama architecture (`model_info['general.architecture']`). Ollama declares
 * whether a model thinks but never its levels: this table is the one place that knows them.
 * Not proven on every model of each architecture (L18). An architecture not listed = levels unknown.
 */
const OLLAMA_THINKING_LEVELS: Readonly<Record<string, readonly ThinkingLevel[]>> = {
  gptoss: ['low', 'medium', 'high'],
};

export function ollamaThinkingLevels(architecture: string | undefined): ThinkingLevel[] | undefined {
  const levels = architecture ? OLLAMA_THINKING_LEVELS[architecture] : undefined;
  return levels ? [...levels] : undefined;
}

/** Whether thinking can be on. Only an explicit detected `false` excludes (an absent detection is unknown = compatible). */
export const thinkingAllowed = (detected: DetectedDefaults | undefined): boolean => detected?.thinking !== false;

/** Whether `level` can be the default: excluded when the model does not think, or when the detected levels do not list it. */
export const thinkingLevelAllowed = (level: ThinkingLevel, detected: DetectedDefaults | undefined): boolean =>
  thinkingAllowed(detected) && (detected?.levels === undefined || detected.levels.includes(level));

/**
 * The one write rule for the reasoning defaults (API, MCP, CLI through the API). Refuses only values the
 * request CHANGES that the detection excludes; a stored value left as it is never blocks the other edits.
 * The runtime clamp (provider/resolve.ts) applies the same two predicates to the stored values.
 */
export function reasoningSettingError(
  next: ModelCapabilities | undefined,
  stored: ModelCapabilities | undefined,
  detected: DetectedDefaults | undefined,
): { path: string; message: string } | null {
  if (next?.thinking === true && stored?.thinking !== true && !thinkingAllowed(detected)) {
    return { path: 'capabilities.thinking', message: 'Ollama declares that this model does not reason: thinking cannot be turned on' };
  }
  const level = next?.thinkingLevel;
  if (level !== undefined && level !== stored?.thinkingLevel && !thinkingLevelAllowed(level, detected)) {
    return {
      path: 'capabilities.thinkingLevel',
      message: detected?.thinking === false
        ? 'Ollama declares that this model does not reason: no reasoning level can be set'
        : `Reasoning level "${level}" is not offered by this model (levels: ${(detected?.levels ?? []).join(', ')})`,
    };
  }
  return null;
}

/** Where the support answer (`supported`, `levels`) comes from: the probe, the catalog, or nowhere. */
export type ReasoningOrigin = 'detected' | 'catalog' | 'unset';
/** Where the default (`default`, `defaultLevel`) comes from: pinned by the operator, the catalog, or not declared. */
export type ReasoningDefaultOrigin = 'manual' | 'catalog' | 'unset';

/** What a model offers for reasoning and what it defaults to (ROUT-1324); shared by the API, MCP, CLI and dashboard. */
export interface EffectiveReasoning {
  /** Whether the model reasons: detected, else the catalog, else `null` (unknown). The operator never decides it. */
  supported: boolean | null;
  /** The levels the model offers; `null` = not declared (on/off or unknown, never guessed). */
  levels: ThinkingLevel[] | null;
  origin: ReasoningOrigin;
  /** Stored `capabilities.thinking === true`: an absent value is off, nothing is on by a hidden default. */
  default: boolean;
  defaultLevel: ThinkingLevel | null;
  defaultOrigin: ReasoningDefaultOrigin;
  /** The stored default is excluded by the detection, so the runtime clamp drops it (same predicates). */
  storedIgnored: boolean;
}

/**
 * `stored` = the capabilities as saved on the instance (before the runtime clamp), the other fields are the
 * instance's own. One rule for every surface, built on the same predicates as the clamp and the write rule.
 */
export function effectiveReasoning(input: {
  stored?: ModelCapabilities | undefined;
  detectedDefaults?: DetectedDefaults | undefined;
  catalogCapabilities?: ModelCapabilities | undefined;
  capabilitiesPinned?: boolean | undefined;
}): EffectiveReasoning {
  const { stored, detectedDefaults: detected, catalogCapabilities: catalog } = input;
  let supported: boolean | null = null;
  let levels: ThinkingLevel[] | null = null;
  let origin: ReasoningOrigin = 'unset';
  if (detected) {
    supported = detected.thinking;
    levels = detected.thinking && detected.levels ? [...detected.levels] : null;
    origin = 'detected';
  } else if (catalog?.thinking !== undefined) {
    supported = catalog.thinking;
    origin = 'catalog';
  }
  const level = stored?.thinkingLevel;
  return {
    supported,
    levels,
    origin,
    default: stored?.thinking === true,
    defaultLevel: level ?? null,
    defaultOrigin: input.capabilitiesPinned ? 'manual' : catalog ? 'catalog' : 'unset',
    storedIgnored: (stored?.thinking === true && !thinkingAllowed(detected))
      || (level !== undefined && !thinkingLevelAllowed(level, detected)),
  };
}
