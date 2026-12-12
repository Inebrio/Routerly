import { describe, it, expect, beforeEach } from 'vitest'
import { readRoutingMemory, claimRoutingTurn, writeRoutingEntry, recordRoutingOutcome, routingOutcomesBlock, resetRoutingMemoryForTests, type RoutingEntry } from './routingMemoryStore.js'
import type { ConversationTurn } from './conversationCache.js'

const HOUR = 60 * 60 * 1_000
/** A turn as `beginConversationTurn` builds it for a conversation with a header: one slot for every turn. */
const withHeader = (n: number, slot = 'r:t:c:x'): ConversationTurn =>
  ({ storeSlot: slot, lookupSlot: slot, expectedKey: `k${n - 1}`, inputsKey: `k${n}`, ttlMs: 1 })
/** Without a header the slot is the chain of inputs, so it moves at every turn. */
const withoutHeader = (n: number): ConversationTurn =>
  ({ storeSlot: `r:t:h:k${n}`, lookupSlot: `r:t:h:k${n - 1}`, expectedKey: `k${n - 1}`, inputsKey: `k${n}`, ttlMs: 1 })
const entry = (turn: number, model = `m${turn}`): RoutingEntry => ({ turn, blocks: [`b${turn}`], model })
const decide = (t: ConversationTurn, now = 0, count = 5) => { const n = claimRoutingTurn(t, now); writeRoutingEntry(t, entry(n), count, now); return n }

beforeEach(() => resetRoutingMemoryForTests())

describe('routing memory store (ROUT-1407)', () => {
  it('a conversation nobody wrote is new, and reading changes nothing', () => {
    expect(readRoutingMemory(withHeader(1), 5, 0)).toEqual({ state: 'new', entries: [], next: 1 })
    expect(readRoutingMemory(withHeader(1), 5, 0).next).toBe(1)
  })

  it.each([['with a header', withHeader], ['without a header', withoutHeader]] as const)('continues the previous turns %s', (_, turnOf) => {
    decide(turnOf(1)); decide(turnOf(2))
    const read = readRoutingMemory(turnOf(3), 5, 1)
    expect(read.state).toBe('continued')
    expect(read.entries.map(e => e.turn)).toEqual([1, 2])
    expect(read.next).toBe(3)
  })

  it('the same turn again (a tool-loop round, a resend) is repeated, not added, and keeps its number', () => {
    decide(withHeader(1)); decide(withHeader(2))
    const read = readRoutingMemory(withHeader(2), 5, 1)
    expect(read.repeated).toEqual(entry(2))
    expect(read.entries.map(e => e.turn)).toEqual([1])
    expect(read.next).toBe(2)
  })

  it('without a header, a resend of the last turn is repeated, not added (ROUT-1407 review)', () => {
    decide(withoutHeader(1)); decide(withoutHeader(2))
    const read = readRoutingMemory(withoutHeader(2), 5, 1)
    expect(read.repeated).toEqual(entry(2))
    expect(read.entries.map(e => e.turn)).toEqual([1])
    expect(readRoutingMemory(withoutHeader(3), 5, 2).entries.map(e => e.turn)).toEqual([1, 2])
  })

  it('without a header, the first turns of two conversations do not share a count (ROUT-1407 review)', () => {
    const firstOf = (id: string): ConversationTurn =>
      ({ storeSlot: `r:t:h:${id}`, lookupSlot: 'r:t:h:empty', expectedKey: 'empty', inputsKey: id, ttlMs: 1 })
    expect(claimRoutingTurn(firstOf('a'), 0)).toBe(1)
    expect(claimRoutingTurn(firstOf('b'), 0)).toBe(1)
  })

  it('a history the client changed (other inputs) is new', () => {
    decide(withHeader(1)); decide(withHeader(2))
    const rewritten = { ...withHeader(3), expectedKey: 'rewritten', inputsKey: 'other' }
    expect(readRoutingMemory(rewritten, 5, 1).state).toBe('new')
    expect(readRoutingMemory({ ...withoutHeader(3), lookupSlot: 'r:t:h:never' }, 5, 1).state).toBe('new')
  })

  it('expires one hour after the last turn, and a turn slides the hour', () => {
    decide(withHeader(1), 0)
    expect(readRoutingMemory(withHeader(2), 5, HOUR - 1).state).toBe('continued')
    expect(readRoutingMemory(withHeader(2), 5, HOUR).state).toBe('new')
    decide(withHeader(2), HOUR - 1)
    expect(readRoutingMemory(withHeader(3), 5, 2 * HOUR - 2).state).toBe('continued')
  })

  it('a full register keeps floor(memoryCount / 2) turns and says compacted, and the write keeps the cut', () => {
    for (let n = 1; n <= 5; n++) decide(withHeader(n), n, 5)
    const read = readRoutingMemory(withHeader(6), 5, 6)
    expect(read.state).toBe('compacted')
    expect(read.entries.map(e => e.turn)).toEqual([4, 5])
    decide(withHeader(6), 6, 5)
    expect(readRoutingMemory(withHeader(7), 5, 7).entries.map(e => e.turn)).toEqual([4, 5, 6])
    expect(readRoutingMemory(withHeader(7), 5, 7).state).toBe('continued')
  })

  it('two turns decided at the same time get different numbers and both stay', () => {
    decide(withHeader(1))
    const a = withHeader(2), b = { ...withHeader(2), inputsKey: 'k2b' }
    const na = claimRoutingTurn(a, 1), nb = claimRoutingTurn(b, 1)
    expect(new Set([na, nb]).size).toBe(2)
    writeRoutingEntry(a, entry(na), 5, 2); writeRoutingEntry(b, entry(nb), 5, 2)
    expect(readRoutingMemory({ ...withHeader(3), expectedKey: 'k2b', inputsKey: 'k3' }, 5, 3).entries.map(e => e.turn)).toEqual([1, na, nb])
  })

  it('without a header, turns that move to a new slot do not lose the register', () => {
    for (let n = 1; n <= 4; n++) decide(withoutHeader(n), n)
    expect(readRoutingMemory(withoutHeader(5), 10, 5).entries.map(e => e.turn)).toEqual([1, 2, 3, 4])
  })

  it('keeps at most 1000 conversations: the one least recently used leaves first', () => {
    for (let i = 0; i < 1001; i++) decide(withHeader(1, `slot-${i}`), i)
    expect(readRoutingMemory(withHeader(2, 'slot-0'), 5, 1001).state).toBe('new')
    expect(readRoutingMemory(withHeader(2, 'slot-1'), 5, 1001).state).toBe('continued')
    expect(readRoutingMemory(withHeader(2, 'slot-1000'), 5, 1001).state).toBe('continued')
  })

  it('expired conversations are dropped when something is written', () => {
    decide(withHeader(1, 'old'), 0)
    decide(withHeader(1, 'new'), 2 * HOUR)
    expect(readRoutingMemory(withHeader(2, 'old'), 5, 2 * HOUR).state).toBe('new')
  })
})

/** A turn as the llm policy leaves it for the tracker: decided and written. */
const decided = (t: ConversationTurn, now = 0) => { const n = decide(t, now); t.routingEntry = { entry: entry(n), memoryCount: 5, written: true }; return n }

describe('routing memory outcomes (ROUT-1408)', () => {
  for (const mk of [withHeader, withoutHeader]) {
    describe(mk === withHeader ? 'with a header' : 'without a header', () => {
      it('outcome of turn k appears once, in the entry of the first turn built after it settled', () => {
        const t1 = mk(1), t2 = mk(2), t3 = mk(3)
        decided(t1)
        expect(routingOutcomesBlock(t2, 2, true, 1)).toBeUndefined()
        recordRoutingOutcome(t1, 'ok', 2)
        expect(routingOutcomesBlock(t2, 2, true, 3)).toBe('<outcomes>\nturn 1: ok\n</outcomes>')
        decided(t2, 3)
        expect(routingOutcomesBlock(t3, 3, true, 4)).toBeUndefined()
      })

      it('turn 2 decided before 1 closed has no block A; turn 3 reports turn 1 and, when closed, turn 2', () => {
        const t1 = mk(1), t2 = mk(2), t3 = mk(3)
        decided(t1)
        const n2 = claimRoutingTurn(t2, 1)
        expect(routingOutcomesBlock(t2, n2, true, 1)).toBeUndefined()
        writeRoutingEntry(t2, entry(n2), 5, 1); t2.routingEntry = { entry: entry(n2), memoryCount: 5, written: true }
        recordRoutingOutcome(t1, 'ok', 2); recordRoutingOutcome(t2, 'error 500', 2)
        expect(routingOutcomesBlock(t3, 3, true, 3)).toBe('<outcomes>\nturn 1: ok\nturn 2: error 500\n</outcomes>')
      })

      it('the last word before it is reported wins; a simulation does not consume; after the report it is ignored', () => {
        const t1 = mk(1), t2 = mk(2)
        decided(t1)
        recordRoutingOutcome(t1, 'error 500', 1); recordRoutingOutcome(t1, 'fallback m9', 1)
        expect(routingOutcomesBlock(t2, 2, false, 2)).toContain('fallback m9')
        expect(routingOutcomesBlock(t2, 2, true, 2)).toContain('fallback m9')
        recordRoutingOutcome(t1, 'aborted', 3)
        expect(routingOutcomesBlock(t2, 2, true, 3)).toBeUndefined()
      })
    })
  }

  it('an outcome after the conversation expired, or never registered, is ignored without error', () => {
    const t1 = withHeader(1)
    decided(t1)
    expect(() => recordRoutingOutcome(t1, 'ok', HOUR + 1)).not.toThrow()
    expect(routingOutcomesBlock(withHeader(2), 2, true, HOUR + 2)).toBeUndefined()
    resetRoutingMemoryForTests()
    expect(() => recordRoutingOutcome(t1, 'ok', 5)).not.toThrow()
  })
})
