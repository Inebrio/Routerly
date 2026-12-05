import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'
import type { Message } from '@routerly/shared'
import {
  conversationKey, hashMessage, recallSentPrefix, rememberSentPrefix, resetSentPrefixStore, sentPrefixStats,
  stripCacheControl, MAX_AGE_MS, MAX_ENTRIES, MAX_TOTAL_CHARS,
} from './sentPrefixStore.js'

const user = (content: Message['content']): Message => ({ role: 'user', content })
const bot = (content: string): Message => ({ role: 'assistant', content })
const block = (text: string, extra: Record<string, unknown> = {}) => ({ type: 'text' as const, text, ...extra })
const marker = { type: 'ephemeral' }

function remember(originals: Message[], sent: Message[], key = 'k'): void {
  rememberSentPrefix(key, originals.map(hashMessage), sent, originals.map((m) => m.role))
}
const recall = (originals: Message[], key = 'k') => recallSentPrefix(key, originals, originals.map(hashMessage))

beforeEach(() => resetSentPrefixStore())
afterEach(() => vi.useRealTimers())

describe('sent prefix store', () => {
  it('replays what was sent for the messages that did not change', () => {
    remember([user('the one'), bot('the two')], [user('one'), bot('the two')])
    const got = recall([user('the one'), bot('the two'), user('three')])
    expect(got.consumed).toBe(2)
    expect(got.messages).toEqual([user('one'), bot('the two')])
  })

  it('holds only the rewritten messages', () => {
    remember([user('unchanged text'), user('the two')], [user('unchanged text'), user('two')])
    expect(sentPrefixStats()).toEqual({ entries: 1, chars: JSON.stringify(user('two')).length, messages: 2 })
  })

  it('stops at the first message the client edited', () => {
    remember([user('a'), user('b'), user('c')], [user('A'), user('B'), user('C')])
    const got = recall([user('a'), user('edited'), user('c')])
    expect(got).toEqual({ consumed: 1, messages: [user('A')] })
  })

  it('reuses a merged list only when every original it stood for is still there', () => {
    const originals = [user('a'), bot('b'), user('c')]
    remember(originals, [user('summary of a, b and c')])
    expect(recall([...originals, user('d')])).toEqual({ consumed: 3, messages: [user('summary of a, b and c')] })
    expect(recall([user('a'), bot('edited'), user('c'), user('d')])).toEqual({ consumed: 0, messages: [] })
  })

  it('treats a moved cache marker as the same message and puts the current one on the replayed text', () => {
    const before = [user([block('the long one', { cache_control: marker })])]
    remember(before, [user([block('long one', { cache_control: marker })])])
    expect(recall([user([block('the long one')]), user('next')]).messages).toEqual([user([block('long one')])])
    const moved = recall([user([block('the long one', { cache_control: { type: 'ephemeral', ttl: '1h' } })])])
    expect(moved.messages).toEqual([user([block('long one', { cache_control: { type: 'ephemeral', ttl: '1h' } })])])
  })

  it('treats one text block and the same string as the same message (Claude Code, ROUT-1052)', () => {
    remember([user([block('the long one', { cache_control: marker })])], [user([block('long one', { cache_control: marker })])])
    const got = recall([user('the long one'), user('next')])
    expect(got.consumed).toBe(1)
    expect(got.messages).toEqual([user([block('long one')])])
  })

  it('holds nothing for a block message that went out as the equivalent string', () => {
    remember([user([block('same')])], [user('same')])
    expect(sentPrefixStats()).toEqual({ entries: 1, chars: 0, messages: 1 })
  })

  it('keeps one marker on the replayed list when its blocks no longer line up', () => {
    const originals = [user([block('a', { cache_control: marker })]), user([block('b', { cache_control: marker })])]
    remember(originals, [user('merged')])
    expect(recall(originals).messages).toEqual([user([block('merged', { cache_control: marker })])])
  })

  it('moves a marker whose block is gone to the last block that can carry one', () => {
    const original = [{ role: 'assistant', content: [block('x'), block('y', { cache_control: marker })] } as Message]
    remember(original, [{ role: 'assistant', content: [block('xy'), { type: 'thinking', thinking: 't' }] } as unknown as Message])
    expect(recall(original).messages[0]!.content).toEqual([block('xy', { cache_control: marker }), { type: 'thinking', thinking: 't' }])
  })

  it('separates routers, tokens, system prompts and first messages', () => {
    const msgs: Message[] = [{ role: 'system', content: 's' }, user('hello')]
    const hashes = msgs.map(hashMessage)
    const base = conversationKey('r', 't', undefined, msgs, hashes)
    expect(conversationKey('r2', 't', undefined, msgs, hashes)).not.toBe(base)
    expect(conversationKey('r', 't2', undefined, msgs, hashes)).not.toBe(base)
    expect(conversationKey('r', 't', 'other system', msgs, hashes)).not.toBe(base)
    const longer = [...msgs, bot('reply')]
    expect(conversationKey('r', 't', undefined, longer, longer.map(hashMessage))).toBe(base)
  })

  it('forgets after an hour', () => {
    vi.useFakeTimers()
    remember([user('a')], [user('A')])
    vi.advanceTimersByTime(MAX_AGE_MS + 1)
    expect(recall([user('a')]).consumed).toBe(0)
    expect(sentPrefixStats()).toEqual({ entries: 0, chars: 0, messages: 0 })
  })

  it('drops the oldest entries beyond the entry and size ceilings', () => {
    for (let i = 0; i <= MAX_ENTRIES; i++) remember([user(`q${i}`)], [user(`a${i}`)], `k${i}`)
    expect(sentPrefixStats().entries).toBe(MAX_ENTRIES)
    expect(recall([user('q0')], 'k0').consumed).toBe(0)

    resetSentPrefixStore()
    const big = 'x'.repeat(MAX_TOTAL_CHARS / 2)
    for (const k of ['a', 'b', 'c']) remember([user(k)], [user(big)], k)
    expect(sentPrefixStats().chars).toBeLessThanOrEqual(MAX_TOTAL_CHARS)
    expect(recall([user('c')], 'c').consumed).toBe(1)
    expect(recall([user('a')], 'a').consumed).toBe(0)
    // one conversation too big to hold is simply not held
    remember([user('huge')], [user('x'.repeat(MAX_TOTAL_CHARS + 1))], 'huge')
    expect(recall([user('huge')], 'huge').consumed).toBe(0)
  })

  it('strips cache markers at any depth', () => {
    expect(stripCacheControl([{ a: [{ cache_control: 1, b: 2 }] }])).toEqual([{ a: [{ b: 2 }] }])
  })
})
