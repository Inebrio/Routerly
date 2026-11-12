import type { Message } from '@routerly/shared'
import type { ProxyContext } from '../../reverse-proxy/context.js'

export interface PolicyInput {
  ctx: ProxyContext
  /** Current messages of the attempt (the shape the lane serialises). Never mutate them. */
  messages: Message[]
  /** The step's `keep`, as configured. */
  keep?: number | undefined
  /** Token budget for the messages alone (target minus system/tools). Infinity when the model has no window. */
  budget: number
}

/**
 * One compaction policy. Returns the new messages, or `input.messages` itself when
 * there is nothing to do (that identity is how the processor tells a no-op). A throw is
 * a `failed` step and the processor fails open.
 */
export type PolicyRun = (input: PolicyInput) => Message[] | Promise<Message[]>
