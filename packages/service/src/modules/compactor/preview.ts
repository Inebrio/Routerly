import { COMPACTOR_DEFAULT_TARGET_PERCENT, compactorTriggerTokens, type CompactorConfig } from '@routerly/shared'

export interface CompactorPreview {
  decision: 'fits' | 'would-compact' | 'would-skip' | 'unchecked' | 'disabled'
  fits: boolean
  wouldCompact: boolean
  estimatedTokens: number
  window?: number
  target?: number
  /** Present (true) when the candidate has prompt cache and the router inhibits cache rewrites (ROUT-1069). */
  cacheProtected?: true
  /** With `cacheProtected`: estimated tokens the request must exceed before the compactor runs. */
  triggerTokens?: number
}

/**
 * Dry run of the compactor's per-attempt decision (route_preview): same order as
 * the `compactor.apply` processor, but it only compares sizes. No policy runs, no
 * LLM call; `would-compact` means a policy would be tried, not that it would succeed.
 * It sizes the request as given: a prefix compacted on an earlier turn is not replayed.
 */
export function previewCompactorDecision(
  cfg: CompactorConfig | undefined,
  estimatedTokens: number,
  window: number | undefined,
  isLastCandidate: boolean,
  cacheProtected = false,
): CompactorPreview {
  const possible = !!cfg && cfg.mode !== 'never' && cfg.policies.some((p) => p.enabled)

  if (!window) return { decision: 'unchecked', fits: true, wouldCompact: false, estimatedTokens }
  const target = Math.floor((window * (cfg?.targetPercent ?? COMPACTOR_DEFAULT_TARGET_PERCENT)) / 100)
  const triggerTokens = possible ? compactorTriggerTokens(cfg, window, cacheProtected) : undefined
  const base = {
    estimatedTokens,
    window,
    target,
    ...(cacheProtected && triggerTokens !== undefined ? { cacheProtected: true as const, triggerTokens } : {}),
  }

  if (estimatedTokens <= window) {
    const wouldCompact = triggerTokens !== undefined && estimatedTokens > triggerTokens
    return { ...base, decision: wouldCompact ? 'would-compact' : 'fits', fits: true, wouldCompact }
  }
  if (possible) return { ...base, decision: 'would-compact', fits: false, wouldCompact: true }
  const decision = cfg?.contextCheck === false ? 'disabled' : isLastCandidate ? 'unchecked' : 'would-skip'
  return { ...base, decision, fits: false, wouldCompact: false }
}
