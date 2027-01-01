import type { FastifyRequest, FastifyReply, FastifyBaseLogger } from 'fastify'
import type { ToolLoopState } from '../routing/routingMemoryStore.js'
import type {
  AuxiliaryKind,
  ChatCompletionRequest,
  CompactorCallStat,
  Message,
  ModelConfig,
  OptimizerCallStat,
  RouterConfig,
  RoutingCandidate,
  UsageInfo,
} from '@routerly/shared'
import type { EffectivePii } from '../pii/piiScrubber.js'
import type { PlaceholderMap } from '../pii/reversible.js'
import type { FallbackStrategyType, TraceEntry } from '@routerly/shared'
import type { UpstreamResponse } from '../resilience/classifier.js'
import type { CallDecision } from '../routing/call-config.js'
import type { ConversationTurn } from '../routing/conversationCache.js'
import type { ExhaustionLog } from './exhaustion.js'
import type { RequestToken } from '../auth/request-token.js'
import type { PendingSentPrefix } from '../optimizers/cache-prefix.js'
import type { RequestPrefix } from '../guardrails/checked-memory.js'

export interface ProxyResult {
  kind: 'stream' | 'json' | 'block' | 'passthrough'
  // stream: body is an AsyncIterable<ChatCompletionChunk> (raw provider stream);
  //         pii.output / guardrail.response WRAP it in response.postprocess (Plan 5,
  //         decision #13 stream-transform-chain); egress pumps the final iterator.
  // json:   full response object for non-streaming.
  // block:  wire-faithful error/block payload + status. If body is present, egress
  //         writes it; if body is omitted the block already wrote its own bytes
  //         (streaming hijack) and egress is a no-op.
  // passthrough: verbatim upstream Response already piped by upstream.execute.
  status?: number
  body?: unknown            // stream: AsyncIterable; json/block: response object
  headers?: Record<string, string> // provider response headers to forward (OpenAI lane, non-Responses)
}

export interface ProxyContext {
  // identity / io
  protocol: 'openai' | 'anthropic'
  req: FastifyRequest
  reply: FastifyReply
  log: FastifyBaseLogger

  // auth (decorated by the existing auth plugin, unchanged)
  router: RouterConfig
  routerId: string
  /** Token the request authenticated with, with its experiment attribution when it has one (ROUT-1121). */
  token?: RequestToken

  /** Turn of this client request (`turnTaskId`), computed once from the request as received; every usage record of a client call carries it. */
  taskId?: string

  // trace
  traceId: string
  /**
   * Id the caller chose for this request (`x-routerly-trace`), so it can follow the
   * trace on the management side channel. Request-only: it is never forwarded
   * upstream and never appears on the response.
   */
  correlationId?: string
  /** Publishes a trace entry on the kernel event bus. Installed by trace.ingress. */
  emit?: (entry: TraceEntry) => void
  /** Mirror of `router.traceContent`, read once by trace.ingress. */
  captureContent?: boolean
  /** Mirror of the bound routing profile's `traceContent`: routing/judge text only. */
  captureRoutingContent?: boolean
  /** Playground: content is emitted on the live side channel only, never stored. */
  captureLive?: boolean
  /** Phase currently being walked, stamped by runProxy so emitters need not repeat it. */
  phase?: string
  conversationId?: string
  /** Set at ingress on an accessory request (ROUT-1110); absent = work. */
  auxiliary?: AuxiliaryKind

  // request views
  original: unknown                 // raw parsed client body, verbatim
  request: ChatCompletionRequest    // canonical OpenAI view (=== original for the OpenAI lane)
  stream: boolean
  passthrough: boolean              // true = verbatim upstream lane
  // /v1/responses: same lane, same routing, different wire shape on the way out. The
  // request is decoded to the chat view up front (responses-compat), so only egress
  // and the byte-writing block paths need to know.
  responsesApi?: boolean

  /**
   * Set by `forwardToRouter` (RTR-02) while forwarding through an Orchestrator, to the
   * Orchestrator's own id — read back into `LLMCallContext.orchestratorId` by the lanes'
   * `cctx` construction so `trackUsage` records it (AC5). Absent for a direct call to a
   * plain Router.
   */
  orchestratorId?: string
  /**
   * Set by `forwardToRouter` on a candidate's view (ROUT-947): true when a later candidate Router of the
   * Orchestrator can still be tried. Absent on a direct call. Read through `hasLaterCandidate`.
   */
  laterRouterAvailable?: () => Promise<boolean>
  /**
   * Set by the moderation fallback when the router refused with "switch model on moderation refusal" off
   * (ROUT-947): the refusal is the answer, so an Orchestrator does not try its next candidate either.
   */
  refusalFinal?: true
  /** Internal: this routing pass found no destination satisfying the privacy requirements (never reaches a client or trace). */
  privacyBlocked?: boolean
  /** Set by routing.prepare when a passthrough exception rule picked the target; read into usage records. */
  routedBy?: 'exception'

  // routing / attempt loop
  candidates?: RoutingCandidate[]
  /** Fallback strategy of the routing profile that scored `candidates`; absent = next-best. */
  fallbackStrategy?: FallbackStrategyType
  attempt?: { model: ModelConfig; candidate: RoutingCandidate }
  /** Set by `compactor.apply` (upstream.prepare) with the reason: the lane skips this attempt without calling the provider. Cleared by the lane. */
  skipAttempt?: string | undefined
  /** Pristine `messages` of the request, cloned by `compactor.apply` before its first rewrite and restored before every later attempt. */
  compactorSnapshot?: { messages: Message[] }
  /** Conversation the request belongs to, read at routing time (ROUT-1108); the usage record of the answered call settles it. */
  conversationTurn?: ConversationTurn
  /** What `compactor.apply` did to the current attempt (the last attempt's wins); threaded into the usage record. Unset when it did not compact. */
  compactor?: CompactorCallStat | undefined
  /** Call-configuration decision (tier) for this request; absent when no enabled config applies. */
  callDecision?: CallDecision
  /** Tool-loop state (keepModelInToolLoop), computed at ingress on the request as received, before any processor rewrites it (ROUT-1074). */
  toolLoop?: ToolLoopState
  /** The model this round was pinned to (a continuation of a remembered turn), set by routing.prepare. */
  toolLoopPinned?: string
  // Task 7 (resilience): the upstream.execute processor stashes a failed candidate's raw error
  // here (never for BudgetExceededError — that's a local skip, not an upstream fault) so the
  // routing.execute attempt loop can classify + record it at the connection-level resilience key
  // without re-catching the same error a second time. Cleared by the attempt loop after use.
  attemptError?: unknown
  attemptResponse?: UpstreamResponse

  // middleware state (built in request.preprocess by Plan 5)
  piiInput?: EffectivePii
  piiOutput?: EffectivePii
  /** Request-side PII policies of every router level, redact and reversible: what a judge reads is masked with them all. */
  piiJudge?: EffectivePii[]
  /** Reversible PII placeholders for THIS request only (memory, never persisted or traced). */
  /** Undefined in an orchestrator candidate's response pass: pii.restore runs once, outside (ROUT-944). */
  piiMap?: PlaceholderMap | undefined
  /** Start of the conversation as received, computed at ingress for rules with requestRounds 'first'. */
  requestPrefix?: RequestPrefix
  requestInjection?: string | null
  requestInjectionApplied?: boolean // one-shot guard: upstream.prepare re-runs per fallback candidate; merge must apply only once

  // outcome
  result?: ProxyResult
  usage?: UsageInfo
  error?: unknown
  blockedBy?: string          // guardrail rule id that HARD-BLOCKED, or 'budget' for a limit 429; consumed by usage.finalize (Plan 5)
  /** Orchestrator candidate that set `blockedBy` (ROUT-943): usage.finalize records the block on it, not on the orchestrator. */
  blockedRouter?: RouterConfig
  /** The `budget` block is a guardrail judge's, not a model's (RLY-739): a pinned tool round is not the model's failure. */
  judgeOverBudget?: boolean
  /**
   * Set by trace.ingress on an orchestrator with content capture when a candidate has reversible PII (ROUT-943): the
   * untagged entries (the orchestrator's own) carry no content. The candidate views expose false (their text is what they send).
   */
  withholdOriginals?: boolean
  /** Failures of every candidate this request tried, and the cooldowns that removed some (ROUT-1002); shared with orchestrator candidate views. */
  exhaustion?: ExhaustionLog
  noModelsStatus?: number     // HTTP status answered with noModelsError: 503, or the last upstream error's (ROUT-1098)
  noModelsError?: string      // router had no available model (503 / last upstream error); usage.finalize records an 'error' row (ROUT-794)
  guardrailTriggered?: string // log-only guardrail rule id; threaded into LLMCallContext by upstream.execute; internal usage attribution only
  piiRedacted?: string[]      // input-scrub redaction list; threaded into LLMCallContext for usage attribution
  optimizerStats?: OptimizerCallStat[] // what each optimizer step removed from this prompt; threaded into the usage record (T63)
  /** Per router level, what to remember of the messages sent once the provider answers (ROUT-1068). */
  sentPrefix?: Record<string, PendingSentPrefix>
  /** While optimizers work on the new messages only: the originals of the ones already sent (ROUT-1068). */
  optimizerHistory?: Message[]
}
