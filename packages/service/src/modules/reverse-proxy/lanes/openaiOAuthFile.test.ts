import { describe, it, expect } from 'vitest';
import { mkdtemp, writeFile, readFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveCodexToken, parseCodexAuth } from './openaiOAuthForward.js';

const log = { info() {}, warn() {} } as never;
const jwt = (exp: number) => `h.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.s`;

describe('auth.json import errors', () => {
  it('missing file: actionable, path-free, no chmod advice', async () => {
    const err = await resolveCodexToken('/nonexistent/auth.json', log).catch((e) => e);
    expect(err.code).toBe('auth_file_unreadable');
    expect(err.message).toMatch(/does not exist on the host running Routerly/);
    expect(err.message).not.toContain('/nonexistent');
    expect(err.message).not.toMatch(/chmod|chown/);
  });
  it('malformed JSON', async () => {
    const d = await mkdtemp(join(tmpdir(), 'ra-')); const p = join(d, 'a.json'); await writeFile(p, '{oops');
    await expect(resolveCodexToken(p, log)).rejects.toThrow(/not valid JSON/);
  });
  it('incomplete login', () => {
    expect(() => parseCodexAuth(JSON.stringify({ auth_mode: 'apikey' }))).toThrow(/has no ChatGPT login/);
    expect(() => parseCodexAuth(JSON.stringify({ tokens: { access_token: 'a' } }))).toThrow(/has no ChatGPT login/);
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
    await expect(resolveCodexToken(p, log)).rejects.toThrow(/not readable by the Routerly service user/);
  });
});
