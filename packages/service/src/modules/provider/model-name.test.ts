import { describe, it, expect } from 'vitest'
import type { ModelConfig } from '@routerly/shared'
import { bareUpstreamName, matchesModelName, modelsNamed } from './model-name.js'

const m = (id: string, upstreamModelId?: string): ModelConfig => ({ id, name: id, provider: 'openai', endpoint: 'http://x', ...(upstreamModelId ? { upstreamModelId } : {}) })

describe('model names (ROUT-1067)', () => {
  it('strips only the prefix of the model itself', () => {
    expect(bareUpstreamName(m('anthropic/haiku', 'anthropic/haiku'))).toBe('haiku')
    expect(bareUpstreamName(m('ollama/fox/arch:1b', 'fox/arch:1b'))).toBe('fox/arch:1b')
  })

  it('matches the id, the upstream id or the suffix', () => {
    const model = m('acme/gpt', 'vendor-gpt')
    expect(['acme/gpt', 'vendor-gpt', 'gpt'].every((n) => matchesModelName(model, n))).toBe(true)
    expect(matchesModelName(model, 'pt')).toBe(false)
  })

  it('prefers the exact id, then provider names, then alias and snapshot', () => {
    const exact = m('a/x'), other = m('b/x'), dated = m('a/y-20250101')
    expect(modelsNamed('a/x', [exact, other])).toEqual([exact])
    expect(modelsNamed('x', [exact, other])).toEqual([exact, other])
    expect(modelsNamed('y', [dated])).toEqual([dated])
    expect(modelsNamed('a/y', [dated])).toEqual([dated])
  })

  it('does not confuse two dated snapshots or a longer family name', () => {
    expect(modelsNamed('y-20240101', [m('a/y-20250101')])).toEqual([])
    expect(modelsNamed('y', [m('a/y-mini')])).toEqual([])
  })

  it('accepts a namespaced upstream id under another prefix', () => {
    const model = m('my-account/claude', 'my-account/claude')
    expect(modelsNamed('claude', [model])).toEqual([model])
  })
})
