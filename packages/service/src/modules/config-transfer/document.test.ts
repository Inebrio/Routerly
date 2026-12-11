import { describe, it, expect, vi } from 'vitest'

vi.mock('../../lib/crypto-cred.js', () => ({
  encryptCredential: vi.fn((v: string) => `enc:${v}`),
  decryptCredential: vi.fn((v: string) => { if (v === 'broken') throw new Error('bad tag'); return `plain:${v}` }),
  loadCredentialKey: vi.fn(),
}))

import { buildSecretPayload, buildSections, CredentialUnreadableError, EXPORT_PUBLIC_CRED_FIELDS } from './document.js'
import type { ExportState } from './document.js'
import { CONFIG_EXPORT_SECTIONS } from '@routerly/shared'

const state = (): ExportState => ({
  connections: [
    { id: 'c1', providerId: 'openai', label: 'OpenAI', enabled: true, credentials: { apiKey: 'sk-openai-KNOWN' }, catalogSeen: ['x'] },
    { id: 'c2', providerId: 'bedrock', label: 'AWS', enabled: true, credentials: { awsAccessKeyId: 'AKIA-KNOWN', awsSecretAccessKey: 'aws-secret-KNOWN', awsRegion: 'eu-west-1' } },
    { id: 'c3', providerId: 'openai-oauth', label: 'OAuth', enabled: true, credentials: { oauthEnc: 'oauth-cipher', expiresAt: 5 } },
  ] as any,
  instances: [{ id: 'm1', connectionId: 'c1', upstreamModelId: 'gpt', contextWindow: 1000, source: 'catalog', conformance: { ok: true }, isNew: true, unavailable: { reason: 'x' }, autoDisabled: true }] as any,
  spendGroups: [{ id: 'g1', name: 'G', routerIds: ['r1'], limits: [], createdAt: '2026-01-01' }],
  profiles: [
    { id: 'p-builtin', kind: 'routing', label: 'Preset', version: 1, builtin: true, policies: [], selector: 'x', fallbackStrategy: 'y' },
    { id: 'p1', kind: 'routing', label: 'Mine', version: 3, builtin: false, policies: [], selector: 'x', fallbackStrategy: 'y' },
  ] as any,
  routers: [
    { id: 'r1', name: 'One', tokens: [{ id: 't1', token: 'sk-rt-r1-KNOWN', tokenSnippet: 'sk-…', createdAt: '2026', lastUsedAt: '2026', labels: ['a'], userId: 'u' }], members: [{ userId: 'u' }], playgroundPresets: [], routingWarnings: [], effectiveRouting: {}, revision: 'x' },
    { id: 'r2', name: 'Two', tokens: [{ id: 't2', token: 'sk-rt-r2-KNOWN', createdAt: '2026' }], members: [] },
  ] as any,
  experiments: [
    { id: 'e1', name: 'AB', rotation: 'random', variants: [{ id: 'v1', routerId: 'r1' }, { id: 'v2', routerId: 'r2' }], tokens: [{ id: 'et1', token: 'sk-ex-KNOWN', createdAt: '2026' }], judgeScores: { v1: {} }, createdAt: '2026' },
    { id: 'e2', name: 'Solo', rotation: 'random', variants: [{ id: 'v3', routerId: 'r1' }], tokens: [{ id: 'et2', token: 'sk-ex2-KNOWN', createdAt: '2026' }], createdAt: '2026' },
  ] as any,
})

const all = () => true
const only = (...ids: string[]) => (id: string) => ids.includes(id)
const KNOWN = ['sk-openai-KNOWN', 'AKIA-KNOWN', 'aws-secret-KNOWN', 'oauth-cipher', 'sk-rt-r1-KNOWN', 'sk-rt-r2-KNOWN', 'sk-ex-KNOWN', 'sk-ex2-KNOWN']

describe('clear-text sections', () => {
  it('carry no token, key or credential cipher text', () => {
    const text = JSON.stringify(buildSections(state(), CONFIG_EXPORT_SECTIONS, all))
    for (const v of KNOWN) expect(text).not.toContain(v)
    expect(text).not.toContain('"tokens"')
  })

  it('keep only the public credential fields, without awsAccessKeyId', () => {
    const { connections } = buildSections(state(), ['connections'], all)
    expect(EXPORT_PUBLIC_CRED_FIELDS).not.toContain('awsAccessKeyId')
    expect(connections!.find(c => c.id === 'c2')!.credentials).toEqual({ awsRegion: 'eu-west-1' })
    expect(connections!.find(c => c.id === 'c1')).not.toHaveProperty('credentials')
    expect(connections![0]).not.toHaveProperty('catalogSeen')
  })

  it('leave out derived and runtime fields', () => {
    const doc = buildSections(state(), CONFIG_EXPORT_SECTIONS, all)
    expect(doc.models![0]).toEqual({ id: 'm1', connectionId: 'c1', upstreamModelId: 'gpt', contextWindow: 1000, source: 'catalog' })
    expect(doc.spendGroups![0]).not.toHaveProperty('createdAt')
    for (const f of ['members', 'playgroundPresets', 'routingWarnings', 'effectiveRouting', 'revision', 'tokens']) expect(doc.routers![0]).not.toHaveProperty(f)
    for (const f of ['judgeScores', 'createdAt', 'tokens']) expect(doc.experiments![0]).not.toHaveProperty(f)
  })

  it('export only the operator profiles, not the built-in presets', () => {
    const { profiles } = buildSections(state(), ['profiles'], all)
    expect(profiles!.map(p => p.id)).toEqual(['p1'])
    expect(profiles![0]).not.toHaveProperty('version')
  })

  it('only the selected sections, routers limited to the scope', () => {
    const doc = buildSections(state(), ['routers'], only('r1'))
    expect(Object.keys(doc)).toEqual(['routers'])
    expect(doc.routers!.map(r => r.id)).toEqual(['r1'])
  })
})

describe('secret payload', () => {
  it('carries tokens without the fields derived from their use', () => {
    const p = buildSecretPayload(state(), CONFIG_EXPORT_SECTIONS, { tokens: true, credentials: false }, all)
    expect(p.routerTokens!.r1).toEqual([{ id: 't1', token: 'sk-rt-r1-KNOWN', tokenSnippet: 'sk-…', createdAt: '2026', labels: ['a'] }])
    expect(Object.keys(p.experimentTokens!)).toEqual(['e1', 'e2'])
    expect(p).not.toHaveProperty('connectionCredentials')
  })

  it('carries credentials in the connection input shape, instance-encrypted fields decrypted', () => {
    const p = buildSecretPayload(state(), CONFIG_EXPORT_SECTIONS, { tokens: false, credentials: true }, all)
    const byId = p.connectionCredentials!
    expect(byId.c1).toEqual({ apiKey: 'sk-openai-KNOWN' })
    expect(byId.c2).toEqual({ awsAccessKeyId: 'AKIA-KNOWN', awsSecretAccessKey: 'aws-secret-KNOWN' })
    expect(byId.c3).toEqual({ oauthPlain: 'plain:oauth-cipher', expiresAt: 5 })
    expect(p).not.toHaveProperty('routerTokens')
  })

  it('experiment tokens of an out-of-scope router are not exported', () => {
    const onlyA = buildSecretPayload(state(), CONFIG_EXPORT_SECTIONS, { tokens: true, credentials: false }, only('r1'))
    expect(Object.keys(onlyA.routerTokens!)).toEqual(['r1'])
    expect(Object.keys(onlyA.experimentTokens!)).toEqual(['e2'])
    const both = buildSecretPayload(state(), CONFIG_EXPORT_SECTIONS, { tokens: true, credentials: false }, only('r1', 'r2'))
    expect(Object.keys(both.experimentTokens!)).toEqual(['e1', 'e2'])
  })

  it('a connection without secret credentials has no entry', () => {
    const s = state()
    s.connections!.push({ id: 'c4', providerId: 'ollama', label: 'Local', enabled: true, credentials: {} } as any)
    s.connections!.push({ id: 'c5', providerId: 'vertex', label: 'V', enabled: true, credentials: { vertexProjectId: 'p', vertexLocation: 'eu' } } as any)
    const p = buildSecretPayload(s, ['connections'], { tokens: false, credentials: true }, all)
    expect(Object.keys(p.connectionCredentials!)).toEqual(['c1', 'c2', 'c3'])
  })

  it('a credential this instance cannot decrypt is an explicit error, never a silent gap', () => {
    const s = state()
    s.connections![2]!.credentials = { oauthEnc: 'broken' }
    expect(() => buildSecretPayload(s, ['connections'], { tokens: false, credentials: true }, all)).toThrow(CredentialUnreadableError)
  })

  it('secrets only of the selected sections', () => {
    const p = buildSecretPayload(state(), ['routers'], { tokens: true, credentials: true }, all)
    expect(Object.keys(p)).toEqual(['routerTokens'])
  })

  it('carry no user of a token, secrets included (ROUT-1359)', () => {
    const p = buildSecretPayload(state(), ['routers'], { tokens: true, credentials: false }, all)
    expect(JSON.stringify(p)).toContain('sk-rt-r1-KNOWN')
    expect(JSON.stringify(p)).not.toContain('userId')
    expect(JSON.stringify(buildSections(state(), CONFIG_EXPORT_SECTIONS, all))).not.toContain('userId')
  })
})
