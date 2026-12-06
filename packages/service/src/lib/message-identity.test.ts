import { describe, it, expect } from 'vitest'
import { foldTextContent } from './message-identity.js'

describe('foldTextContent', () => {
  it('writes one bare text block as its string, in messages and in tool results', () => {
    expect(foldTextContent({ role: 'user', content: [{ type: 'text', text: 'hi' }] })).toEqual({ role: 'user', content: 'hi' })
    expect(foldTextContent({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'text', text: 'out' }] }] }))
      .toEqual({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'out' }] })
    expect(foldTextContent({ role: 'user', content: [] })).toEqual({ role: 'user', content: '' })
  })

  it('keeps what is more than one bare text', () => {
    for (const content of [
      [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }],
      [{ type: 'text', text: 'a', citations: [] }],
      [{ type: 'image', source: {} }],
      null,
    ]) expect(foldTextContent({ role: 'user', content })).toEqual({ role: 'user', content })
  })

  it('does not change the object it is given', () => {
    const message = { role: 'user', content: [{ type: 'text', text: 'hi' }] }
    foldTextContent(message)
    expect(message.content).toEqual([{ type: 'text', text: 'hi' }])
  })
})
