import { describe, it, expect } from 'vitest'
import { CONFIG_EXPORT_SECTIONS } from '@routerly/shared'
import { parseImportDocument } from './import-schema.js'
import { buildSections } from './document.js'
import { realisticState } from '../../test-support/config-state.js'

const header = { format: 'routerly-config', version: 1, exportedAt: '2026-12-08T10:00:00.000Z', routerlyVersion: '0.6.2' }
const exported = () => ({ ...header, sections: [...CONFIG_EXPORT_SECTIONS], ...buildSections(realisticState(), CONFIG_EXPORT_SECTIONS, () => true) })
const secrets = { contains: { tokens: true, credentials: false }, kdf: { name: 'scrypt', N: 131072, r: 8, p: 1, salt: 'c2FsdA==' }, cipher: { name: 'aes-256-gcm', iv: 'aXY=', tag: 'dGFn' }, data: 'ZGF0YQ==' }

describe('parseImportDocument', () => {
  it('a real export document has no invalid element', () => {
    const r = parseImportDocument(exported())
    expect(r.ok).toBe(true)
    if (r.ok) expect([...r.invalid]).toEqual([])
  })

  it('an unknown format, version or secrets shape is 422 config_import_unsupported', () => {
    for (const doc of [{ ...exported(), format: 'other' }, { ...exported(), version: 99 }, { ...exported(), secrets: { ...secrets, kdf: 'scrypt' } }, { ...exported(), secrets: { data: 'x' } }]) {
      const r = parseImportDocument(doc)
      expect(r).toMatchObject({ ok: false, status: 422, body: { error: 'config_import_unsupported' } })
    }
    expect(parseImportDocument({ ...exported(), secrets }).ok).toBe(true)
  })

  it('a broken structure is 400 validation_failed naming the place', () => {
    const cases: Array<[unknown, string]> = [
      [null, 'document'],
      [[1], 'document'],
      [{ ...exported(), sections: 'routers' }, 'document.sections'],
      [{ ...exported(), sections: ['users'] }, 'document.sections.0'],
      [{ ...exported(), exportedAt: 5 }, 'document.exportedAt'],
      [{ ...exported(), routers: {} }, 'document.routers'],
      [{ ...exported(), routers: [1] }, 'document.routers'],
      [{ ...header, sections: ['routers'] }, 'document.routers'],
      [{ ...header, sections: [], routers: [] }, 'document.routers'],
    ]
    for (const [doc, path] of cases) {
      const r = parseImportDocument(doc)
      expect(r.ok, path).toBe(false)
      if (!r.ok) {
        expect(r.status).toBe(400)
        expect(r.body.error).toBe('validation_failed')
        expect(r.body.fields!.map(f => f.path)).toContain(path)
      }
    }
  })

  it('a file with only the header and empty sections is valid', () => {
    const r = parseImportDocument({ ...header, sections: ['routers', 'models'], routers: [], models: [] })
    expect(r.ok && r.invalid.size).toBe(0)
  })

  it('an element without a usable id, with a wrong base field or an unknown provider is invalid alone', () => {
    const doc = exported()
    doc.routers!.push({ name: 'No id' } as any, { id: '../etc', name: 'Bad id' } as any, { id: 'r-x', name: 5 } as any, { id: 'r-k', name: 'K', kind: 'gateway' } as any)
    doc.connections!.push({ id: 'c-x', providerId: 'nope', label: 'X' } as any)
    doc.models!.push({ id: 'a/b', connectionId: 'c-openai' } as any)
    doc.experiments!.push({ id: 'e-x', name: 'X', variants: [{ id: 'v' }] } as any)
    doc.profiles!.push({ id: 'p-x', kind: 'weird' } as any)
    const r = parseImportDocument(doc)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect([...r.invalid.keys()]).toEqual(['connections:2', 'models:3', 'profiles:1', 'routers:4', 'routers:5', 'routers:6', 'routers:7', 'experiments:1'])
    expect(r.invalid.get('connections:2')).toEqual([{ path: 'providerId', message: 'unknown provider' }])
    expect(r.invalid.get('routers:4')![0]!.path).toBe('id')
    expect(r.invalid.get('routers:6')![0]!.path).toBe('name')
    expect(r.invalid.get('experiments:1')![0]!.path).toBe('variants.0.routerId')
  })

  it('a dedicated connection id built from a free model id is valid', () => {
    const doc = exported()
    doc.connections!.push({ id: 'conn-for-openai ufficio/gpt-4o-mini – x', providerId: 'openai', label: 'X' } as any)
    const r = parseImportDocument(doc)
    expect(r.ok && r.invalid.size).toBe(0)
  })

  it('the same id twice in a section: the second is invalid', () => {
    const doc = exported()
    doc.routers!.push({ ...doc.routers![1]!, name: 'Copy' })
    const r = parseImportDocument(doc)
    expect(r.ok && r.invalid.get('routers:4')).toEqual([{ path: 'id', message: 'id repeated in the file' }])
  })
})
