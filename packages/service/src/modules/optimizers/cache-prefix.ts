/**
 * Glue between the proxy context and the sent-prefix store (ROUT-1068): hold back the messages
 * already sent while the optimizers run, replay them for the compactor (ROUT-1069), and remember
 * what went out once the provider answered.
 */
import type { Message } from '@routerly/shared'
import type { ProxyContext } from '../reverse-proxy/context.js'
import { mergeIntoSystemMessage, withoutInjection, withoutSystemInjection } from '../reverse-proxy/injection.js'
import { conversationKey, hashMessage, recallSentPrefix, rememberSentPrefix, type RecalledPrefix } from './sentPrefixStore.js'

/** What one router level of a request will remember when the provider answers. */
export interface PendingSentPrefix {
  key: string
  hashes: string[]
  roles: string[]
  /** Orchestrator level only: its own output. A candidate router changes the request after it. */
  output?: Message[]
  /** Noted by the compactor for one attempt, not by the optimizers for the whole request. */
  byCompactor?: true
}

export interface HeldPrefix {
  /** Messages replayed from the previous turn. */
  reused: number
  /** Messages the optimizers work on. */
  fresh: number
  /** Put the replayed prefix back in front of whatever the optimizers left, and note what to remember. */
  release(): void
}

/** What was already sent for these client messages, and what to remember once the provider answers. */
function lookupSentPrefix(ctx: ProxyContext, originals: Message[], system: unknown): { prefix: RecalledPrefix; pending: PendingSentPrefix } {
  const hashes = originals.map(hashMessage)
  const key = conversationKey(ctx.router.id, ctx.token?.id, system, originals, hashes)
  return { prefix: recallSentPrefix(key, originals, hashes), pending: { key, hashes, roles: originals.map((m) => m.role) } }
}

/** Replaced, never mutated: a failed orchestrator candidate restores the previous object. */
function notePending(ctx: ProxyContext, pending: PendingSentPrefix): void {
  ctx.sentPrefix = { ...ctx.sentPrefix, [ctx.router.id]: pending }
}

/**
 * Cut the request down to the messages not sent before. `ctx.optimizerHistory` keeps the originals
 * of the held part for the steps that judge the conversation as a whole (caveman's language check).
 */
export function holdSentPrefix(ctx: ProxyContext): HeldPrefix | undefined {
  const originals = ctx.request.messages
  if (!Array.isArray(originals) || originals.length === 0) return undefined
  const { prefix, pending } = lookupSentPrefix(ctx, originals, (ctx.request as { system?: unknown }).system)
  ctx.request.messages = originals.slice(prefix.consumed)
  ctx.optimizerHistory = originals.slice(0, prefix.consumed)
  return {
    reused: prefix.consumed,
    fresh: originals.length - prefix.consumed,
    release() {
      ctx.request.messages = [...prefix.messages, ...ctx.request.messages]
      delete ctx.optimizerHistory
      notePending(ctx, { ...pending, ...(ctx.router.kind === 'orchestrator' ? { output: structuredClone(ctx.request.messages) } : {}) })
    },
  }
}

/**
 * The compactor's side of the same replay (ROUT-1069), for an attempt on a provider with prompt
 * cache: put back what was already sent, so a compaction done on an earlier turn stays in the
 * request. Does nothing when the optimizers already hold the prefix of this router. It runs after
 * the guardrail steering text was merged, which is taken off for the lookup and merged back after.
 * Returns the number of client messages replaced by the remembered ones, undefined when it did not look.
 */
export function restoreSentPrefix(ctx: ProxyContext): number | undefined {
  if (ctx.sentPrefix?.[ctx.router.id]) return undefined
  const messages = ctx.request.messages
  if (!Array.isArray(messages) || messages.length === 0) return undefined
  const injection = ctx.requestInjectionApplied ? ctx.requestInjection : undefined
  const inMessages = !!injection && ctx.protocol === 'openai'
  const originals = inMessages ? withoutInjection(messages, injection, false) : messages
  let system = (ctx.request as { system?: unknown }).system
  if (injection && !inMessages) system = withoutSystemInjection(system, injection)
  const { prefix, pending } = lookupSentPrefix(ctx, originals, system)
  notePending(ctx, { ...pending, byCompactor: true })
  // Left alone when the remembered messages are the very ones the client sent.
  if (prefix.messages.length === prefix.consumed && prefix.messages.every((m, i) => m === originals[i])) return prefix.consumed
  ctx.compactorSnapshot ??= { messages: structuredClone(messages) }
  let replayed = [...prefix.messages, ...originals.slice(prefix.consumed)]
  if (inMessages) {
    replayed = replayed.map((m) => (m.role === 'system' ? structuredClone(m) : m))
    mergeIntoSystemMessage(replayed, injection)
  }
  ctx.request.messages = replayed
  return prefix.consumed
}

/** Forget what `restoreSentPrefix` noted for the previous attempt of this router. */
export function dropRestoredPrefix(ctx: ProxyContext): void {
  if (!ctx.sentPrefix?.[ctx.router.id]?.byCompactor) return
  const { [ctx.router.id]: _dropped, ...others } = ctx.sentPrefix
  ctx.sentPrefix = others
}

/** True when the provider accepted the request: only then does it hold the prefix in its cache. */
function providerAnswered(ctx: ProxyContext): boolean {
  const result = ctx.result
  if (!result || result.kind === 'block') return false
  const status = result.kind === 'passthrough' ? ctx.reply?.statusCode : result.status
  return (status ?? 200) < 300
}

/** Remember what this router level sent. Never throws into the response. */
export function recordSentPrefix(ctx: ProxyContext): void {
  const pending = ctx.sentPrefix?.[ctx.router.id]
  if (!pending) return
  // A fallback without prompt cache that compacted: what it received is not what the cached provider holds.
  const compaction = ctx.compactor
  if (!pending.output && compaction && !compaction.promptCache && compaction.steps.some((s) => s.outcome === 'applied')) return
  try {
    let sent = pending.output ?? ctx.request.messages
    if (!pending.output && ctx.protocol === 'openai' && ctx.requestInjectionApplied && ctx.requestInjection) {
      sent = withoutInjection(sent, ctx.requestInjection, pending.roles.includes('system'))
    }
    rememberSentPrefix(pending.key, pending.hashes, sent, pending.roles)
  } catch (err) {
    ctx.log.warn?.({ err }, 'optimizers: could not remember the sent prefix')
  }
}

export function recordSentPrefixOnAnswer(ctx: ProxyContext): void {
  if (providerAnswered(ctx)) recordSentPrefix(ctx)
}
