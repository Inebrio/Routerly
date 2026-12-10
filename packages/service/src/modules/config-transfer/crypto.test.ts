import { describe, it, expect } from 'vitest'
import type { ConfigExportDocument } from '@routerly/shared'
import { inKdfSlot, KdfBusyError, KdfParamsError, KDF_LIMITS, openSecrets, sealSecrets, SecretsDecryptError, KDF } from './crypto.js'

const header = { format: 'routerly-config', version: 1, exportedAt: '2026-12-08T10:00:00.000Z', routerlyVersion: '0.6.2', sections: ['routers'] } as ConfigExportDocument & { sections: any }
const payload = { routerTokens: { r1: [{ id: 't1', token: 'sk-rt-SECRET-VALUE', createdAt: '2026' }] } }
const contains = { tokens: true, credentials: false }
const PASS = 'correct horse battery'

async function sealed(): Promise<ConfigExportDocument> {
  return { ...header, secrets: await sealSecrets(header, contains, payload, PASS) }
}

describe('secrets block (scrypt + AES-256-GCM)', () => {
  it('round-trips with the right passphrase and records the KDF parameters', async () => {
    const doc = await sealed()
    expect(doc.secrets!.kdf).toMatchObject({ name: 'scrypt', N: 2 ** 17, r: 8, p: 1 })
    expect(KDF.N).toBe(131072)
    expect(doc.secrets!.cipher.name).toBe('aes-256-gcm')
    expect(JSON.stringify(doc)).not.toContain('sk-rt-SECRET-VALUE')
    expect(await openSecrets(doc, PASS)).toEqual(payload)
  })

  it('fails with a wrong passphrase', async () => {
    await expect(openSecrets(await sealed(), 'wrong passphrase!!')).rejects.toBeInstanceOf(SecretsDecryptError)
  })

  it('fails when the header is altered', async () => {
    const doc = await sealed()
    await expect(openSecrets({ ...doc, exportedAt: '2026-12-09T10:00:00.000Z' }, PASS)).rejects.toBeInstanceOf(SecretsDecryptError)
    await expect(openSecrets({ ...doc, routerlyVersion: '9.9.9' }, PASS)).rejects.toBeInstanceOf(SecretsDecryptError)
    await expect(openSecrets({ ...doc, sections: ['routers', 'connections'] }, PASS)).rejects.toBeInstanceOf(SecretsDecryptError)
    const s = doc.secrets!
    for (const secrets of [
      { ...s, contains: { tokens: true, credentials: true } },
      { ...s, kdf: { ...s.kdf, salt: Buffer.alloc(16, 1).toString('base64') } },
      { ...s, cipher: { ...s.cipher, iv: Buffer.alloc(12, 1).toString('base64') } },
    ]) {
      await expect(openSecrets({ ...doc, secrets }, PASS)).rejects.toBeInstanceOf(SecretsDecryptError)
    }
  })

  it('fails when the ciphertext or the tag is altered', async () => {
    const doc = await sealed()
    const data = Buffer.from(doc.secrets!.data, 'base64'); data[0] = data[0]! ^ 1
    await expect(openSecrets({ ...doc, secrets: { ...doc.secrets!, data: data.toString('base64') } }, PASS)).rejects.toBeInstanceOf(SecretsDecryptError)
    const shortTag = Buffer.from(doc.secrets!.cipher.tag, 'base64').subarray(0, 4).toString('base64')
    await expect(openSecrets({ ...doc, secrets: { ...doc.secrets!, cipher: { ...doc.secrets!.cipher, tag: shortTag } } }, PASS)).rejects.toBeInstanceOf(SecretsDecryptError)
  })

  it('kdf parameters out of bounds are unsupported, not a wrong passphrase', async () => {
    const doc = await sealed()
    expect(KDF_LIMITS).toEqual({ maxN: 2 ** 20, maxR: 16, maxP: 4, saltBytes: [16, 64], maxMemBytes: 256 * 1024 * 1024 })
    const salt = (n: number) => Buffer.alloc(n, 7).toString('base64')
    // Within each bound but beyond the memory scrypt is allowed: N=2^18 r=8, N=2^20 r=8, N=2^17 r=16.
    for (const kdf of [{ N: 2 ** 18 }, { N: 2 ** 20 }, { r: 16 }, { N: 2 ** 21 }, { N: 2 ** 22 }, { N: 1000 }, { r: 17 }, { r: 0 }, { p: 5 }, { p: 1000 }, { salt: salt(8) }, { salt: salt(65) }, { name: 'argon2' }, { N: '131072' }]) {
      await expect(openSecrets({ ...doc, secrets: { ...doc.secrets!, kdf: { ...doc.secrets!.kdf, ...kdf } as any } }, PASS)).rejects.toBeInstanceOf(KdfParamsError)
    }
    await expect(openSecrets({ ...doc, secrets: { ...doc.secrets!, cipher: { ...doc.secrets!.cipher, name: 'chacha' as any } } }, PASS)).rejects.toBeInstanceOf(KdfParamsError)
    // Inside the bounds the same file is only a decryption failure (salt changed = wrong key).
    await expect(openSecrets({ ...doc, secrets: { ...doc.secrets!, kdf: { ...doc.secrets!.kdf, salt: salt(64) } } }, PASS)).rejects.toBeInstanceOf(SecretsDecryptError)
    await expect(openSecrets(doc, 'wrong passphrase!!')).rejects.toBeInstanceOf(SecretsDecryptError)
    // N=2^20 with r=1 fits the memory: derived, then only a decryption failure (other key).
    await expect(openSecrets({ ...doc, secrets: { ...doc.secrets!, kdf: { ...doc.secrets!.kdf, N: 2 ** 20, r: 1 } } }, PASS)).rejects.toBeInstanceOf(SecretsDecryptError)
    expect(await openSecrets(doc, PASS)).toEqual(payload)
  })

  it('NFC and NFD forms of the same passphrase open the same block', async () => {
    const nfc = 'caffè-è-già-pronto'.normalize('NFC')
    const nfd = nfc.normalize('NFD')
    expect(nfc).not.toBe(nfd)
    const doc = { ...header, secrets: await sealSecrets(header, contains, payload, nfc) }
    expect(await openSecrets(doc, nfd)).toEqual(payload)
  })

  it('uses a fresh salt and iv on every export', async () => {
    const [a, b] = [await sealed(), await sealed()]
    expect(a.secrets!.kdf.salt).not.toBe(b.secrets!.kdf.salt)
    expect(a.secrets!.cipher.iv).not.toBe(b.secrets!.cipher.iv)
  })
})

describe('one derivation at a time', () => {
  it('a second caller waits its turn', async () => {
    const order: string[] = []
    let open!: () => void
    const first = inKdfSlot(() => new Promise<void>(r => { open = () => { order.push('first'); r() } }))
    const second = inKdfSlot(async () => { order.push('second') })
    await new Promise(r => setTimeout(r, 20))
    expect(order).toEqual([])
    open()
    await Promise.all([first, second])
    expect(order).toEqual(['first', 'second'])
  })

  it('gives up with KdfBusyError after the wait and the queue goes on afterwards', async () => {
    let open!: () => void
    const first = inKdfSlot(() => new Promise<void>(r => { open = r }))
    await expect(inKdfSlot(async () => 'never', 30)).rejects.toBeInstanceOf(KdfBusyError)
    open()
    await first
    expect(await inKdfSlot(async () => 'next')).toBe('next')
  })
})
