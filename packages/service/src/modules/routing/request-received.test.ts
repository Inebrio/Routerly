import { describe, it, expect } from 'vitest'
import { clientRequestSettings, clientSentSettings, requestReceivedDetails } from './call-config.js'

describe('clientRequestSettings (ROUT-1102)', () => {
  it('chat: reasoning_effort, verbosity, max_completion_tokens as sent', () => {
    expect(clientRequestSettings({ reasoning_effort: 'high', verbosity: 'low', max_completion_tokens: 900 }, 'chat'))
      .toEqual({ effort: 'high', verbosity: 'low', maxOutputTokens: 900 })
  })
  it('chat: max_tokens when max_completion_tokens is absent', () => {
    expect(clientRequestSettings({ max_tokens: 300 }, 'chat')).toEqual({ maxOutputTokens: 300 })
  })
  it('chat: max_completion_tokens null falls back to max_tokens, as before (return 1)', () => {
    expect(clientRequestSettings({ max_completion_tokens: null, max_tokens: 300 }, 'chat')).toEqual({ maxOutputTokens: 300 })
    expect(clientSentSettings({ max_completion_tokens: null, max_tokens: 300 }, 'chat').maxOutputTokens).toBe(true)
    expect(clientSentSettings({ max_completion_tokens: 200, max_tokens: null }, 'chat').maxOutputTokens).toBe(true)
    expect(clientSentSettings({ max_completion_tokens: null, max_tokens: null }, 'chat').maxOutputTokens).toBe(false)
  })
  it('responses: reasoning.effort, text.verbosity, max_output_tokens', () => {
    expect(clientRequestSettings({ reasoning: { effort: 'medium' }, text: { verbosity: 'high' }, max_output_tokens: 2048 }, 'responses'))
      .toEqual({ effort: 'medium', verbosity: 'high', maxOutputTokens: 2048 })
  })
  it('anthropic: output_config.effort and max_tokens, never a verbosity', () => {
    expect(clientRequestSettings({ output_config: { effort: 'low' }, max_tokens: 512, verbosity: 'high' }, 'anthropic'))
      .toEqual({ effort: 'low', maxOutputTokens: 512 })
  })
  it('absent settings are absent, not defaults; null counts as absent', () => {
    expect(clientRequestSettings({ model: 'x', reasoning_effort: null }, 'chat')).toEqual({})
    expect(clientRequestSettings(undefined, 'responses')).toEqual({})
  })
  it('clientSentSettings derives from the same reader', () => {
    expect(clientSentSettings({ max_tokens: 1 }, 'anthropic')).toEqual({ effort: false, verbosity: false, maxOutputTokens: true })
    expect(clientSentSettings({ verbosity: 'low' }, 'chat')).toEqual({ effort: false, verbosity: true, maxOutputTokens: false })
  })
})

describe('requestReceivedDetails (ROUT-1102)', () => {
  it('carries counts and the settings the client sent, with no message text', () => {
    const body = {
      model: 'claude-opus-5-5',
      messages: [{ role: 'user', content: 'SECRET PROMPT TEXT' }],
      tools: [{ name: 'a' }, { name: 'b' }],
      output_config: { effort: 'high' },
      max_tokens: 4000,
      thinking: { type: 'enabled', budget_tokens: 1000 },
      stream: true,
    }
    const d = requestReceivedDetails(body, 'anthropic', { messageCount: 1, stream: true, estimatedInputTokens: 42 })
    expect(d).toEqual({
      shape: 'anthropic', model: 'claude-opus-5-5', messageCount: 1, toolCount: 2, stream: true, estimatedInputTokens: 42,
      effort: 'high', maxOutputTokens: 4000, thinking: 'enabled',
    })
    expect(JSON.stringify(d)).not.toContain('SECRET PROMPT TEXT')
  })
  it('says whether the estimate is partial (ROUT-1297)', () => {
    const d = requestReceivedDetails({ model: 'm', messages: [] }, 'anthropic', { messageCount: 1, stream: true, estimatedInputTokens: 9, estimatePartial: true })
    expect(d.estimatePartial).toBe(true)
  })
  it('no tools, no settings: tool count 0 and the optional fields absent', () => {
    const d = requestReceivedDetails({ model: 'm', messages: [] }, 'chat', { messageCount: 0, stream: false, estimatedInputTokens: 0 })
    expect(d).toEqual({ shape: 'chat', model: 'm', messageCount: 0, toolCount: 0, stream: false, estimatedInputTokens: 0 })
  })
})
