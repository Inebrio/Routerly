import { planTrim } from '../../optimizers/headroom/index.js'
import type { PolicyRun } from './types.js'

/**
 * headroom's trim: drop the oldest whole turns (then the oldest tool rounds of an
 * over-long agent turn) until the messages fit the budget. The newest turn's opening
 * message and latest round always survive. `keep` is not used: that guarantee is fixed.
 */
export const truncateOldest: PolicyRun = ({ messages, budget }) => {
  const p = planTrim(messages, budget)
  return p.changed ? p.newMessages : messages
}
