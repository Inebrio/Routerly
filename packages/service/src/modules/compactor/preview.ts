import { COMPACTOR_CATALOG, type CompactorConfig } from '@routerly/shared'

export const DEFAULT_TARGET_PERCENT = 80
export const DEFAULT_CLASSES = ['lossless', 'recoverable']

export interface CompactorPreview {
  decision: 'fits' | 'would-compact' | 'would-skip' | 'unchecked' | 'disabled'
  fits: boolean
  wouldCompact: boolean
  estimatedTokens: number
  window?: number
  target?: number
}

/**
 * Dry run of the compactor's per-attempt decision (route_preview): same order as
 * the `compactor.apply` processor, but it only compares sizes. No policy runs, no
 * LLM call; `would-compact` means a policy would be tried, not that it would succeed.
 */
export function previewCompactorDecision(
  cfg: CompactorConfig | undefined,
  estimatedTokens: number,
  window: number | undefined,
  isLastCandidate: boolean,
): CompactorPreview {
  const mode = cfg?.mode ?? 'never'
  const allowed = cfg?.allowedClasses ?? DEFAULT_CLASSES
  const possible =
    mode !== 'never' && !!cfg?.policies.some((p) => p.enabled && allowed.includes(COMPACTOR_CATALOG[p.id].klass))

  if (!window) return { decision: 'unchecked', fits: true, wouldCompact: false, estimatedTokens }
  const target = Math.floor((window * (cfg?.targetPercent ?? DEFAULT_TARGET_PERCENT)) / 100)
  const base = { estimatedTokens, window, target }

  if (estimatedTokens <= window) {
    const wouldCompact = possible && (mode === 'always' || (mode === 'over-threshold' && estimatedTokens > target))
    return { ...base, decision: wouldCompact ? 'would-compact' : 'fits', fits: true, wouldCompact }
  }
  if (possible) return { ...base, decision: 'would-compact', fits: false, wouldCompact: true }
  const decision = cfg?.contextCheck === false ? 'disabled' : isLastCandidate ? 'unchecked' : 'would-skip'
  return { ...base, decision, fits: false, wouldCompact: false }
}
