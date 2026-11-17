import { DEFAULT_CONDENSE_KEEP, planCondense } from '../../optimizers/ccr/index.js'
import type { PolicyRun } from './types.js'

/** ccr's window-keep condensation: the newest `keep` turns (default 3) stay verbatim, older ones are clipped into one block. */
export const condense: PolicyRun = ({ messages, keep }) => {
  const p = planCondense(messages, Math.max(1, keep ?? DEFAULT_CONDENSE_KEEP))
  return p.changed ? p.newMessages : messages
}
