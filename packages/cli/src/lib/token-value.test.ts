import { describe, it, expect } from 'vitest';
import { Readable } from 'node:stream';
import { readTokenValue, errorText } from './token-value.js';

const stdin = (text: string, isTTY = false) => Object.assign(Readable.from([text]), { isTTY }) as unknown as NodeJS.ReadStream;

describe('readTokenValue (ROUT-1314)', () => {
  it('returns --token, nothing without options, and the first trimmed line of stdin', async () => {
    expect(await readTokenValue({ token: 'sk-rt-a' })).toBe('sk-rt-a');
    expect(await readTokenValue({})).toBeUndefined();
    expect(await readTokenValue({ tokenStdin: true }, stdin('  sk-rt-b \nignored\n'))).toBe('sk-rt-b');
  });
  it('refuses both options, a terminal and an empty input', async () => {
    await expect(readTokenValue({ token: 'x', tokenStdin: true })).rejects.toThrow('cannot be used together');
    await expect(readTokenValue({ tokenStdin: true }, stdin('', true))).rejects.toThrow('pipe the value');
    await expect(readTokenValue({ tokenStdin: true }, stdin('\n'))).rejects.toThrow('empty');
  });
  it('errorText prefixes the API code', () => {
    expect(errorText(Object.assign(new Error('already used'), { code: 'token_taken' }))).toBe('token_taken: already used');
    expect(errorText(new Error('plain'))).toBe('plain');
  });
});
