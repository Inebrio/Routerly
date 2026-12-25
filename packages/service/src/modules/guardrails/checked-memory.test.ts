import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  CHECKED_MAX_ENTRIES, CHECKED_TTL_MS, checkedKey, rememberChecked, requestPrefix, resetCheckedMemory, wasChecked,
  type RequestShape,
} from './checked-memory.js'

afterEach(() => { resetCheckedMemory(); vi.useRealTimers() })

const user = { role: 'user', content: 'q' }
const call = { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'w', arguments: '{}' } }] }
const tool = { role: 'tool', tool_call_id: 'c1', content: 'page' }
const use = { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'w', input: {} }] }
const result = { type: 'tool_result', tool_use_id: 'c1', content: 'page' }
const fc = { type: 'function_call', call_id: 'c1', name: 'w', arguments: '{}' }
const out = { type: 'function_call_output', call_id: 'c1', output: 'page' }

const read = (shape: RequestShape, list: unknown[], extra: Record<string, unknown> = {}) =>
  requestPrefix({ [shape === 'responses' ? 'input' : 'messages']: list, ...extra }, shape)

describe('requestPrefix', () => {
  it.each<[RequestShape, unknown[]]>([
    ['chat', [user, call, tool, call, tool]],
    ['messages', [user, use, { role: 'user', content: [result] }]],
    ['responses', [{ type: 'additional_tools' }, user, { type: 'reasoning' }, fc, out]],
    ['responses', [{ type: 'message', ...user }, { type: 'custom_tool_call', call_id: 'c1' }, { type: 'custom_tool_call_output', call_id: 'c1' }]],
  ])('%s tool round: a continuation with the digest of the start of the turn', (shape, list) => {
    const start = list.slice(0, list.findIndex((m) => (m as { role?: string }).role === 'user') + 1)
    expect(read(shape, list)).toEqual({ digest: read(shape, start)!.digest, continuation: true, anchorIsLastUser: true })
  })

  it.each([{ type: 'text', text: 't' }, { type: 'image' }])('the anchor is not the last user message when a tool result comes with a $type', (beside) => {
    expect(read('messages', [user, use, { role: 'user', content: [result, beside] }])!.anchorIsLastUser).toBe(false)
  })

  it.each<[string, RequestShape, unknown[]]>([
    ['the first round', 'chat', [user]],
    ['a prefill with no tool result', 'chat', [user, { role: 'assistant', content: 'a' }]],
    ['a system message after the anchor', 'chat', [user, call, tool, { role: 'system', content: 's' }]],
    ['a text beside the tool result', 'messages', [user, use, { role: 'user', content: [result, { type: 'text', text: 't' }] }]],
    ['an image beside the tool result', 'messages', [user, use, { role: 'user', content: [result, { type: 'image' }] }]],
    ['a developer message after the anchor', 'responses', [user, fc, out, { role: 'developer', content: 'd' }]],
  ])('%s is not a continuation', (_what, shape, list) => {
    expect(read(shape, list)!.continuation).toBe(false)
  })

  it.each<[string, RequestShape, unknown[], Record<string, unknown>?]>([
    ['previous_response_id', 'responses', [user, fc, out], { previous_response_id: 'r1' }],
    ['a stored conversation', 'responses', [user], { conversation: 'c' }],
    ['a stored prompt', 'responses', [user], { prompt: { id: 'p' } }],
    ['an item_reference', 'responses', [{ type: 'item_reference', id: 'x' }, user]],
    ['an unknown item', 'responses', [user, { type: 'web_search_call' }]],
    ['an unknown role', 'chat', [user, { role: 'function', content: 'x' }]],
    ['an unknown role', 'messages', [user, { role: 'developer', content: 's' }]],
    ['a message that is not an object', 'chat', [user, null]],
    ['no user message', 'chat', [call, tool]],
    ['an empty list', 'messages', []],
  ])('nothing to rely on with %s (%s)', (_what, shape, list, extra) => {
    expect(read(shape, list, extra)).toBeUndefined()
  })

  it('nothing to rely on with a string input or no body', () => {
    expect(requestPrefix({ input: 'hi' }, 'responses')).toBeUndefined()
    expect(requestPrefix(undefined, 'chat')).toBeUndefined()
    expect(requestPrefix({}, 'messages')).toBeUndefined()
  })

  it.each<[RequestShape, unknown[]]>([
    ['chat', [call, tool]],
    ['messages', [use, { role: 'user', content: [result] }]],
    ['responses', [fc, out]],
  ])('%s: a system message right after the user one belongs to the start of the turn', (shape, round) => {
    const note = (content: unknown) => ({ role: 'system', content })
    const start = read(shape, [user, note([{ type: 'text', text: 'env', cache_control: { type: 'ephemeral' } }])])!.digest
    expect(read(shape, [user, note('env'), ...round])).toMatchObject({ digest: start, continuation: true })
    expect(read(shape, [user, note('env!'), ...round])!.digest).not.toBe(start)
    expect(read(shape, [user, ...round])!.digest).not.toBe(start)
    // After a tool round it is something new: judged.
    expect(read(shape, [user, ...round, note('env')])!.continuation).toBe(false)
  })

  it('ignores cache markers and the single-text-block form, nothing else', () => {
    const block = { type: 'text', text: 'q' }
    const digest = read('messages', [user], { system: [{ type: 'text', text: 's' }] })!.digest
    const marked = read('messages', [{ role: 'user', content: [{ ...block, cache_control: { type: 'ephemeral' } }] }], { system: [{ type: 'text', text: 's', cache_control: { type: 'ephemeral' } }] })
    expect(marked!.digest).toBe(digest)
    for (const other of [
      read('messages', [{ role: 'user', content: 'q.' }], { system: [{ type: 'text', text: 's' }] }),
      read('messages', [user], { system: [{ type: 'text', text: 's.' }] }),
      read('messages', [{ role: 'user', content: [block, { type: 'text', text: '<system-reminder>r</system-reminder>' }] }], { system: [{ type: 'text', text: 's' }] }),
      read('chat', [user]),
    ]) expect(other!.digest).not.toBe(digest)
    // A tool input is content, not a marker.
    const input = (v: unknown) => read('messages', [user, { role: 'assistant', content: [{ type: 'tool_use', input: { cache_control: v } }] }, user])!.digest
    expect(input(1)).not.toBe(input(2))
  })

  it('a responses request: instructions are part of the start', () => {
    expect(read('responses', [user], { instructions: 'a' })!.digest).not.toBe(read('responses', [user], { instructions: 'b' })!.digest)
  })
})

describe('memory of passed checks', () => {
  it('knows only what was remembered, for every field of the scope', () => {
    rememberChecked(checkedKey({ routerId: 'r', tokenId: 't' }))
    expect(wasChecked(checkedKey({ tokenId: 't', routerId: 'r' }))).toBe(true)
    expect(wasChecked(checkedKey({ routerId: 'r', tokenId: 'u' }))).toBe(false)
  })

  it('forgets after one hour, reading does not extend it', () => {
    vi.useFakeTimers()
    rememberChecked('k')
    vi.advanceTimersByTime(CHECKED_TTL_MS - 1)
    expect(wasChecked('k')).toBe(true)
    vi.advanceTimersByTime(1)
    expect(wasChecked('k')).toBe(false)
  })

  it('drops the oldest entry when full', () => {
    for (let i = 0; i <= CHECKED_MAX_ENTRIES; i++) rememberChecked(`k${i}`)
    expect(wasChecked('k0')).toBe(false)
    expect(wasChecked('k1')).toBe(true)
    expect(wasChecked(`k${CHECKED_MAX_ENTRIES}`)).toBe(true)
  })
})
