import type { CompactorPolicyId } from '@routerly/shared'
import { clearToolResults } from './clear-tool-results.js'
import { condense } from './condense.js'
import { llmSummary } from './llm-summary.js'
import { truncateOldest } from './truncate-oldest.js'
import type { PolicyRun } from './types.js'

/** Implemented policies. A catalog id without an entry here reports `noop: not-implemented`. */
export const POLICIES: Partial<Record<CompactorPolicyId, PolicyRun>> = {
  'clear-tool-results': clearToolResults,
  condense,
  'llm-summary': llmSummary,
  'truncate-oldest': truncateOldest,
}
