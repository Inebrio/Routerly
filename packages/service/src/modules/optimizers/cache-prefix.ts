/**
 * Glue between the proxy context and the sent-prefix store (ROUT-1068): hold back the messages
 * already sent while the optimizers run, and remember what went out once the provider answered.
 */
import type { Message } from '@routerly/shared'
import type { ProxyContext } from '../reverse-proxy/context.js'
import { conversationKey, hashMessage, recallSentPrefix, rememberSentPrefix } from './sentPrefixStore.js'

/** What one router level of a request will remember when the provider answers. */
export interface PendingSentPrefix {
  key: string
  hashes: string[]
  roles: string[]
  /** Orchestrator level only: its own output. A candidate router changes the request after it. */
  output?: Message[]
}

export interface HeldPrefix {
  /** Messages replayed from the previous turn. */
  reused: number
  /** Messages the optimizers work on. */
  fresh: number
  /** Put the replayed prefix back in front of whatever the optimizers left, and note what to remember. */
  release(): void
}

/**
 * Cut the request down to the messages not sent before. `ctx.optimizerHistory` keeps the originals
 * of the held part for the steps that judge the conversation as a whole (caveman's language check).
 */
export function holdSentPrefix(ctx: ProxyContext): HeldPrefix | undefined {
  const originals = ctx.request.messages
  if (!Array.isArray(originals) || originals.length === 0) return undefined
  const hashes = originals.map(hashMessage)
  const system = (ctx.request as { system?: unknown }).system
  const key = conversationKey(ctx.router.id, ctx.token?.id, system, originals, hashes)
  const prefix = recallSentPrefix(key, originals, hashes)
  const roles = originals.map((m) => m.role)
  ctx.request.messages = originals.slice(prefix.consumed)
  ctx.optimizerHistory = originals.slice(0, prefix.consumed)
  return {
    reused: prefix.consumed,
    fresh: originals.length - prefix.consumed,
    release() {
      ctx.request.messages = [...prefix.messages, ...ctx.request.messages]
      delete ctx.optimizerHistory
      const pending: PendingSentPrefix = {
        key,
        hashes,
        roles,
        ...(ctx.router.kind === 'orchestrator' ? { output: structuredClone(ctx.request.messages) } : {}),
      }
      // Replaced, never mutated: a failed orchestrator candidate restores the previous object.
      ctx.sentPrefix = { ...ctx.sentPrefix, [ctx.router.id]: pending }
    },
  }
}

/**
 * The OpenAI lane merges the guardrail steering text into the system message after this stage. It is
 * merged again on every request, so what is remembered must not carry it.
 */
function withoutInjection(messages: Message[], injection: string, hadSystem: boolean): Message[] {
  const at = messages.findIndex((m) => m.role === 'system')
  if (at < 0) return messages
  const sys = messages[at]!
  const rest = (content: Message['content']): Message[] => messages.map((m, i) => (i === at ? { ...m, content } : m))
  if (!hadSystem && sys.content === injection) return messages.filter((_, i) => i !== at)
  if (typeof sys.content === 'string') {
    if (sys.content === injection) return rest('')
    return sys.content.endsWith(`\n\n${injection}`) ? rest(sys.content.slice(0, -(injection.length + 2))) : messages
  }
  if (!Array.isArray(sys.content)) return messages
  const last = sys.content[sys.content.length - 1] as { type?: string; text?: string } | undefined
  return last?.type === 'text' && last.text === injection ? rest(sys.content.slice(0, -1)) : messages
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
