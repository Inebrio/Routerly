import { describe, it, expect } from 'vitest'
import { usageAttribution } from './attribution.js'
import type { ProxyContext } from './context.js'

const ctx = (extra: Record<string, unknown>) =>
  ({ protocol: 'openai', router: { id: 'r' }, request: {}, original: {}, req: {}, ...extra }) as unknown as ProxyContext

describe('usageAttribution', () => {
  it('carries only the router when the call has nothing else', () => {
    expect(usageAttribution(ctx({ piiRedacted: [], request: { user: '' } }))).toEqual({ routerId: 'r', token: undefined })
  })

  it('reads the end user where each lane keeps the client body', () => {
    expect(usageAttribution(ctx({ protocol: 'openai', request: { user: 'chat-user' } })).endUserId).toBe('chat-user')
    expect(usageAttribution(ctx({ protocol: 'anthropic', original: { user: 'messages-user' } })).endUserId).toBe('messages-user')
  })

  it('is a copy of the attempt: what the context becomes afterwards does not change it', () => {
    const context = ctx({ orchestratorId: 'o', token: { id: 't', experiment: { id: 'e', variantId: 'v' } } })
    const taken = usageAttribution(context)
    Object.assign(context, { router: { id: 'next' }, orchestratorId: undefined })
    expect(taken).toEqual({ routerId: 'r', orchestratorId: 'o', token: { id: 't', experiment: { id: 'e', variantId: 'v' } } })
  })
})
