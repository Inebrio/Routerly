import { createCipheriv, createDecipheriv, randomBytes, scrypt as scryptCb, type ScryptOptions } from 'node:crypto';
import type { ConfigExportDocument, ConfigExportSecretPayload, ConfigExportSecrets } from '@routerly/shared';
import { canonicalJson } from '../api/revision.js';

/**
 * Secrets block of an export file (ROUT-1308): scrypt turns the passphrase into a key, AES-256-GCM encrypts the
 * payload, and the AAD is the file header, so a changed header or ciphertext fails to decrypt.
 */

export const KDF = { name: 'scrypt', N: 2 ** 17, r: 8, p: 1 } as const;
/** 128 * N * r = 128 MB for the default cost; a file asking for more is refused by scrypt itself. */
const MAXMEM = 256 * 1024 * 1024;
const KEY_LEN = 32;

/** NFC, so the same phrase typed on another system (composed or decomposed accents) opens the file. */
function scrypt(passphrase: string, salt: Buffer, opts: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => scryptCb(passphrase.normalize('NFC'), salt, KEY_LEN, opts, (err, key) => (err ? reject(err) : resolve(key))));
}

/** Refused because another derivation held the slot for the whole wait. */
export class KdfBusyError extends Error {
  constructor() { super('config_transfer_busy'); }
}

/** A decryption that failed: wrong passphrase, changed header or ciphertext. One cause for both. */
export class SecretsDecryptError extends Error {
  constructor() { super('secrets_decrypt_failed'); }
}

/** The file asks for a KDF or cipher this version does not run, or a cost beyond `KDF_LIMITS`: unsupported, not a wrong passphrase. */
export class KdfParamsError extends Error {
  constructor() { super('kdf_params_unsupported'); }
}

/**
 * What an imported file may ask of scrypt (the file is untrusted). Each bound holds on its own, and the memory the
 * derivation needs, 128 * r * (N + 2 + p) bytes (OpenSSL's count), must also fit MAXMEM: N=2^20 is accepted with r=1,
 * not with r=8. A file beyond any of them is unsupported, never reported as a wrong passphrase.
 */
export const KDF_LIMITS = { maxN: 2 ** 20, maxR: 16, maxP: 4, saltBytes: [16, 64], maxMemBytes: MAXMEM } as const;

function assertKdfParams(s: ConfigExportSecrets): void {
  const { N, r, p, salt } = s.kdf ?? ({} as Partial<ConfigExportSecrets['kdf']>);
  const ints = [N, r, p].every(v => Number.isInteger(v));
  const saltLen = typeof salt === 'string' ? Buffer.from(salt, 'base64').length : -1;
  if (s.kdf?.name !== 'scrypt' || s.cipher?.name !== 'aes-256-gcm' || !ints
    || N! < 2 || N! > KDF_LIMITS.maxN || (N! & (N! - 1)) !== 0 || r! < 1 || r! > KDF_LIMITS.maxR || p! < 1 || p! > KDF_LIMITS.maxP
    || saltLen < KDF_LIMITS.saltBytes[0] || saltLen > KDF_LIMITS.saltBytes[1]
    || 128 * r! * (N! + 2 + p!) > KDF_LIMITS.maxMemBytes) {
    throw new KdfParamsError();
  }
}

let tail: Promise<void> = Promise.resolve();

/**
 * One scrypt derivation at a time (128 MB each): the next waits its turn, and after `waitMs` gives up with
 * `KdfBusyError`, still releasing its turn in order so the queue never stalls.
 */
export async function inKdfSlot<T>(fn: () => Promise<T>, waitMs = 30_000): Promise<T> {
  const prev = tail;
  let release!: () => void;
  tail = new Promise<void>(r => { release = r; });
  let timer: NodeJS.Timeout | undefined;
  const timedOut = await Promise.race([
    prev.then(() => false),
    new Promise<boolean>(r => { timer = setTimeout(() => r(true), waitMs); }),
  ]);
  clearTimeout(timer);
  if (timedOut) {
    void prev.then(release);
    throw new KdfBusyError();
  }
  try {
    return await fn();
  } finally {
    release();
  }
}

type Header = Pick<ConfigExportDocument, 'format' | 'version' | 'exportedAt' | 'routerlyVersion' | 'sections'>;

/** Additional authenticated data: the file header plus every parameter of the block except the tag (an output). */
function aad(header: Header, s: Omit<ConfigExportSecrets, 'data' | 'cipher'> & { cipher: { name: string; iv: string } }): Buffer {
  const { format, version, exportedAt, routerlyVersion, sections } = header;
  return Buffer.from(canonicalJson({
    format, version, exportedAt, routerlyVersion, sections,
    secrets: { contains: s.contains, kdf: s.kdf, cipher: { name: s.cipher.name, iv: s.cipher.iv } },
  }));
}

export async function sealSecrets(
  header: Header,
  contains: ConfigExportSecrets['contains'],
  payload: ConfigExportSecretPayload,
  passphrase: string,
  waitMs?: number,
): Promise<ConfigExportSecrets> {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = await inKdfSlot(() => scrypt(passphrase, salt, { N: KDF.N, r: KDF.r, p: KDF.p, maxmem: MAXMEM }), waitMs);
  const kdf = { ...KDF, salt: salt.toString('base64') };
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad(header, { contains, kdf, cipher: { name: 'aes-256-gcm', iv: iv.toString('base64') } }));
  const data = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  return {
    contains,
    kdf,
    cipher: { name: 'aes-256-gcm', iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64') },
    data: data.toString('base64'),
  };
}

/**
 * Decrypts `doc.secrets` (for the import). Parameters this version does not run are a `KdfParamsError`, checked
 * before any derivation; every other failure is a `SecretsDecryptError`; a busy slot is a `KdfBusyError`.
 */
export async function openSecrets(doc: ConfigExportDocument, passphrase: string, waitMs?: number): Promise<ConfigExportSecretPayload> {
  const s = doc.secrets;
  if (!s || typeof s !== 'object') throw new KdfParamsError();
  assertKdfParams(s);
  const { N, r, p } = s.kdf;
  if (typeof s.kdf.salt !== 'string' || typeof s.cipher.iv !== 'string' || typeof s.cipher.tag !== 'string' || typeof s.data !== 'string') {
    throw new SecretsDecryptError();
  }
  let key: Buffer;
  try {
    key = await inKdfSlot(() => scrypt(passphrase, Buffer.from(s.kdf.salt, 'base64'), { N, r, p, maxmem: MAXMEM }), waitMs);
  } catch (e) {
    if (e instanceof KdfBusyError) throw e;
    throw new SecretsDecryptError();
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(s.cipher.iv, 'base64'));
    decipher.setAAD(aad(doc, s));
    const tag = Buffer.from(s.cipher.tag, 'base64');
    if (tag.length !== 16) throw new SecretsDecryptError(); // a short tag would weaken the check
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(Buffer.from(s.data, 'base64')), decipher.final()]);
    return JSON.parse(plain.toString('utf8')) as ConfigExportSecretPayload;
  } catch {
    throw new SecretsDecryptError();
  }
}
