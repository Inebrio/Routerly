import type { TrackUsageParams } from '../usage/tracker.js'
import type { ProxyContext } from './context.js'

/** The part of a usage record that says who the call belongs to: router, caller and what the request went through. */
export type UsageAttribution = Pick<TrackUsageParams,
  | 'routerId' | 'tokenId' | 'orchestratorId' | 'routedBy' | 'endUserId' | 'sessionId' | 'tags'
  | 'experimentId' | 'experimentVariantId' | 'guardrailTriggered' | 'piiRedacted' | 'optimizerStats' | 'compactor'>

/** For runs that are not traffic (model test, conformance): no router, so no usage record is written. */
export const UNTRACKED: UsageAttribution = { routerId: '' }

/**
 * Attribution of the current attempt, for the lanes that record usage themselves (verbatim and
 * OAuth forwards) instead of going through `llmChat`/`llmStream`. Same sources as their
 * `LLMCallContext`.
 *
 * Call it while the attempt runs: under an Orchestrator `ctx` is the view of the candidate, and
 * a streamed record is written after that view is gone, so the result is a copy and not a
 * reference to the context. Never read these from `ctx.req`: `req.router` stays the router that
 * was called, which under an Orchestrator is not the one serving.
 */
export function usageAttribution(ctx: ProxyContext): UsageAttribution {
  // The Anthropic lane keeps the client body in `original`; the OpenAI lane (Responses included) in `request`.
  const body = (ctx.protocol === 'anthropic' ? ctx.original : ctx.request) as { user?: unknown } | undefined
  const endUserId = typeof body?.user === 'string' ? body.user : ''
  const experiment = ctx.req?.experiment
  return {
    routerId: ctx.router.id,
    ...(ctx.token?.id ? { tokenId: ctx.token.id } : {}),
    ...(ctx.orchestratorId ? { orchestratorId: ctx.orchestratorId } : {}),
    ...(ctx.routedBy ? { routedBy: ctx.routedBy } : {}),
    ...(endUserId ? { endUserId } : {}),
    ...(ctx.conversationId ? { sessionId: ctx.conversationId } : {}),
    ...(ctx.token?.tags ? { tags: ctx.token.tags } : {}),
    ...(experiment ? { experimentId: experiment.id, experimentVariantId: experiment.variantId } : {}),
    ...(ctx.guardrailTriggered ? { guardrailTriggered: ctx.guardrailTriggered } : {}),
    ...(ctx.piiRedacted && ctx.piiRedacted.length > 0 ? { piiRedacted: ctx.piiRedacted } : {}),
    ...(ctx.optimizerStats ? { optimizerStats: ctx.optimizerStats } : {}),
    ...(ctx.compactor ? { compactor: ctx.compactor } : {}),
  }
}
