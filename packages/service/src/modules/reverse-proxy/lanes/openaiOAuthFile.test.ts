import { describe, it, expect } from 'vitest';
import { mkdtemp, writeFile, readFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveCodexToken, parseCodexAuth } from './openaiOAuthForward.js';

const log = { info() {}, warn() {} } as never;
const jwt = (exp: number) => `h.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.s`;

describe('auth.json import errors', () => {
  it('missing file: actionable, no chmod advice', async () => {
    await expect(resolveCodexToken('/nonexistent/auth.json', log)).rejects.toThrow(/not found.*running Routerly/);
  });
  it('malformed JSON', async () => {
    const d = await mkdtemp(join(tmpdir(), 'ra-')); const p = join(d, 'a.json'); await writeFile(p, '{oops');
    await expect(resolveCodexToken(p, log)).rejects.toThrow(/not valid JSON/);
  });
  it('incomplete login', () => {
    expect(() => parseCodexAuth('/x', JSON.stringify({ auth_mode: 'apikey' }))).toThrow(/no ChatGPT login/);
    expect(() => parseCodexAuth('/x', JSON.stringify({ tokens: { access_token: 'a' } }))).toThrow(/no ChatGPT login/);
  });
  it('valid fresh file: returned as is, file untouched', async () => {
    const d = await mkdtemp(join(tmpdir(), 'ra-')); const p = join(d, 'a.json');
    const body = JSON.stringify({ tokens: { access_token: jwt(Math.floor(Date.now() / 1000) + 3600), refresh_token: 'r', account_id: 'acc' } });
    await writeFile(p, body);
    expect((await resolveCodexToken(p, log)).accountId).toBe('acc');
    expect(await readFile(p, 'utf-8')).toBe(body);
  });
  it('unreadable file (EACCES) when not root', async () => {
    if (process.getuid?.() === 0) return;
    const d = await mkdtemp(join(tmpdir(), 'ra-')); const p = join(d, 'a.json'); await writeFile(p, '{}'); await chmod(p, 0);
    await expect(resolveCodexToken(p, log)).rejects.toThrow(/not accessible by the Routerly service user/);
  });
});
