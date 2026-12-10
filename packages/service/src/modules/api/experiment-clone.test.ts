import { describe, it, expect } from 'vitest'
import type { ExperimentConfig } from '@routerly/shared'
import { cloneExperimentConfig, experimentNameTaken } from './experiment-clone.js'

const src = (extra: Partial<ExperimentConfig> = {}): ExperimentConfig => ({
  id: 'src', name: 'Source', rotation: 'sticky', variants: [{ id: 'v1', routerId: 'r1' }],
  tokens: [{ id: 't', token: 'sk-rt-old', tokenSnippet: 'sk-rt-old', createdAt: 'x' }], createdAt: '2026-01-01T00:00:00.000Z', ...extra,
})

describe('cloneExperimentConfig', () => {
  it('builds a new id, name, variant ids, one token and creation time', () => {
    const { experiment, rawToken } = cloneExperimentConfig(src(), { name: 'Copy' })
    expect(experiment.id).not.toBe('src')
    expect(experiment.name).toBe('Copy')
    expect(experiment.variants[0]).toEqual({ id: expect.not.stringMatching(/^v1$/), routerId: 'r1' })
    expect(experiment.tokens).toHaveLength(1)
    expect(experiment.tokens[0]!.token).toBe(rawToken)
    expect(rawToken).not.toBe('sk-rt-old')
    expect(experiment.createdAt).not.toBe('2026-01-01T00:00:00.000Z')
  })

  it('copies a minimal source without making any optional field appear', () => {
    expect(Object.keys(cloneExperimentConfig(src(), { name: 'C' }).experiment).sort()).toEqual(['createdAt', 'id', 'name', 'rotation', 'tokens', 'variants'])
  })

  it('leaves out the verdicts and copies the rest deeply, a judge that is off staying off', () => {
    const source = src({ judge: { enabled: false, modelId: 'm', criteria: ['a'], sampleRate: 0.1 }, judgeScores: { v1: { n: 1 } as never }, minSamplesPerVariant: 5, description: 'd', stickyKey: 'client' })
    const { experiment } = cloneExperimentConfig(source, { name: 'C' })
    expect(experiment).not.toHaveProperty('judgeScores')
    expect(experiment.judge).toEqual(source.judge)
    experiment.judge!.criteria.push('b')
    expect(source.judge!.criteria).toEqual(['a'])
    expect(experiment).toMatchObject({ minSamplesPerVariant: 5, description: 'd', stickyKey: 'client' })
  })

  it('issueToken false: no token', () => {
    const { experiment, rawToken } = cloneExperimentConfig(src(), { name: 'C', issueToken: false })
    expect(experiment.tokens).toEqual([])
    expect(rawToken).toBeUndefined()
  })
})

describe('experimentNameTaken', () => {
  it('compares without case and surrounding space', () => {
    expect(experimentNameTaken([src()], '  SOURCE ')).toBe(true)
    expect(experimentNameTaken([src()], 'Other')).toBe(false)
  })
})
