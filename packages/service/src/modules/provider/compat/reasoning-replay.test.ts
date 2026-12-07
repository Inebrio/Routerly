import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG_PATHS } from '../../../lib/paths.js';
import { ServiceContainer, EventBus } from '../../../core/index.js';
import { providerModule } from '../index.js';
import {
  clearReasoningStore, flushReasoningStore, rememberReasoning, restoreReasoning,
  startReasoningStore, stopReasoningStore,
} from './reasoning-replay.js';

const FILE = CONFIG_PATHS.reasoningReplay;
const HOUR = 60 * 60 * 1000;

const call = (id: string) => ({ role: 'assistant', tool_calls: [{ id }] });
const recalled = (id: string): unknown => restoreReasoning([call(id)], 'reasoning_content')[0]!['reasoning_content' as keyof ReturnType<typeof call>];
const entriesOnDisk = () => JSON.parse(readFileSync(FILE, 'utf-8')).entries as Record<string, { reasoning: string; at: number }>;
const writeStore = (entries: unknown) => writeFileSync(FILE, JSON.stringify({ version: 1, entries }));
const setSettings = (s: Record<string, unknown>) => writeFileSync(CONFIG_PATHS.settings, JSON.stringify(s));

/** A restart: the pending write lands, the memory is lost, the file is read again. */
async function restart(): Promise<void> {
  await stopReasoningStore();
  clearReasoningStore();
  startReasoningStore();
}

beforeEach(() => {
  mkdirSync(CONFIG_PATHS.config, { recursive: true });
  mkdirSync(CONFIG_PATHS.data, { recursive: true });
  rmSync(FILE, { recursive: true, force: true });
  setSettings({});
  clearReasoningStore();
});

afterEach(async () => {
  await stopReasoningStore();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('reasoning store persistence', () => {
  it('survives a restart, for tool-call turns and text turns, in a 0600 file', async () => {
    startReasoningStore();
    rememberReasoning({ tool_calls: [{ id: 'call_1' }] }, 'why the tool');
    rememberReasoning({ content: 'the answer' }, 'why the answer');
    await restart();

    expect(recalled('call_1')).toBe('why the tool');
    expect(restoreReasoning([{ role: 'assistant', content: 'the answer' }], 'reasoning_content')[0]).toMatchObject({ reasoning_content: 'why the answer' });
    expect(statSync(FILE).mode & 0o777).toBe(0o600);
    expect(readdirSync(CONFIG_PATHS.data).filter(n => n.endsWith('.tmp'))).toEqual([]);
  });

  it('writes some seconds after a change, not at once', async () => {
    vi.useFakeTimers();
    startReasoningStore();
    rememberReasoning({ tool_calls: [{ id: 'call_1' }] }, 'r');
    expect(existsSync(FILE)).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);
    vi.useRealTimers();
    await flushReasoningStore(); // waits for the write the timer started
    expect(Object.keys(entriesOnDisk())).toEqual(['c:call_1']);
  });

  it('writes nothing before it is started', async () => {
    rememberReasoning({ tool_calls: [{ id: 'call_1' }] }, 'r');
    await flushReasoningStore();
    expect(existsSync(FILE)).toBe(false);
  });

  it('a missing file is an empty store', () => {
    startReasoningStore();
    expect(recalled('call_1')).toBeUndefined();
  });

  it.each([
    ['not JSON', 'SECRET TEXT {{{'],
    ['empty', ''],
    ['null', 'null'],
    ['another shape', '[1,2]'],
    ['another version', '{"version":9,"entries":{}}'],
    ['no entries', '{"version":1}'],
  ])('a damaged file (%s) is an empty store, never an error, and is replaced', async (_name, body) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    writeFileSync(FILE, body);
    expect(() => startReasoningStore()).not.toThrow();
    expect(recalled('call_1')).toBeUndefined();
    expect(warn.mock.calls.flat().join(' ')).not.toContain('SECRET');
    rememberReasoning({ tool_calls: [{ id: 'call_2' }] }, 'new');
    await restart();
    expect(recalled('call_2')).toBe('new');
  });

  it('an unreadable path is an empty store and a failed write never throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mkdirSync(FILE);
    expect(() => startReasoningStore()).not.toThrow();
    rememberReasoning({ tool_calls: [{ id: 'call_1' }] }, 'r');
    await expect(flushReasoningStore()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
    expect(recalled('call_1')).toBe('r');
    rmSync(FILE, { recursive: true });
    await flushReasoningStore(); // retried
    expect(Object.keys(entriesOnDisk())).toEqual(['c:call_1']);
  });

  it('skips broken entries and keeps the good ones', () => {
    const at = Date.now();
    writeStore({ 'c:a': null, 'c:b': { reasoning: 1, at }, 'c:c': { reasoning: 'x' }, 'c:d': { reasoning: 'good', at } });
    startReasoningStore();
    expect(recalled('d')).toBe('good');
    expect(recalled('b')).toBeUndefined();
  });

  it('keeps entries 24 hours: older ones are dropped at load and removed from the file', async () => {
    const now = Date.now();
    writeStore({ 'c:old': { reasoning: 'old', at: now - 24 * HOUR - 1000 }, 'c:young': { reasoning: 'young', at: now - 23 * HOUR } });
    startReasoningStore();
    expect(recalled('old')).toBeUndefined();
    expect(recalled('young')).toBe('young');
    await flushReasoningStore();
    expect(Object.keys(entriesOnDisk())).toEqual(['c:young']);
  });

  it('expires in memory after 24 hours and the periodic sweep takes it off the disk', async () => {
    vi.useFakeTimers();
    startReasoningStore();
    rememberReasoning({ tool_calls: [{ id: 'call_1' }] }, 'r');
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(23 * HOUR);
    expect(recalled('call_1')).toBe('r');
    await vi.advanceTimersByTimeAsync(HOUR + 60_000);
    expect(recalled('call_1')).toBeUndefined();
    vi.useRealTimers();
    await flushReasoningStore();
    expect(entriesOnDisk()).toEqual({});
  });

  it('keeps at most 2000 entries, the newest, also when the file holds more', async () => {
    startReasoningStore();
    for (let i = 0; i < 2005; i++) rememberReasoning({ tool_calls: [{ id: `n${i}` }] }, `r${i}`);
    await restart();
    expect(Object.keys(entriesOnDisk())).toHaveLength(2000);
    expect(recalled('n4')).toBeUndefined();
    expect(recalled('n5')).toBe('r5');
    expect(recalled('n2004')).toBe('r2004');

    await stopReasoningStore();
    clearReasoningStore();
    const at = Date.now();
    // Written out of order: the age decides, not the position in the file.
    writeStore(Object.fromEntries(Array.from({ length: 2002 }, (_, i) => [`c:f${i}`, { reasoning: 'x', at: at - i }])));
    startReasoningStore();
    expect(recalled('f2001')).toBeUndefined();
    expect(recalled('f2000')).toBeUndefined();
    expect(recalled('f0')).toBe('x');
    await flushReasoningStore();
    expect(Object.keys(entriesOnDisk())).toHaveLength(2000);
  });

  it('with traceContentRetentionHours 0 the file is removed at start and nothing is written', async () => {
    writeStore({ 'c:before': { reasoning: 'x', at: Date.now() } });
    writeFileSync(`${FILE}.1.abcd.tmp`, 'left over');
    setSettings({ traceContentRetentionHours: 0 });
    startReasoningStore();
    await flushReasoningStore();
    expect(existsSync(FILE)).toBe(false);
    expect(existsSync(`${FILE}.1.abcd.tmp`)).toBe(false);
    expect(recalled('before')).toBeUndefined();
    rememberReasoning({ tool_calls: [{ id: 'call_1' }] }, 'r');
    await flushReasoningStore();
    expect(existsSync(FILE)).toBe(false);
    expect(recalled('call_1')).toBe('r'); // still served from memory
  });

  it('setting the retention to 0 removes the file within a minute; text held then is never written later', async () => {
    vi.useFakeTimers();
    startReasoningStore();
    rememberReasoning({ tool_calls: [{ id: 'call_1' }] }, 'r');
    await vi.advanceTimersByTimeAsync(5_000);
    vi.useRealTimers();
    await flushReasoningStore();
    expect(existsSync(FILE)).toBe(true);
    await stopReasoningStore();

    vi.useFakeTimers();
    startReasoningStore();
    setSettings({ traceContentRetentionHours: 0 });
    await vi.advanceTimersByTimeAsync(60_000);
    vi.useRealTimers();
    await flushReasoningStore();
    expect(existsSync(FILE)).toBe(false);

    setSettings({ traceContentRetentionHours: 24 });
    rememberReasoning({ tool_calls: [{ id: 'call_2' }] }, 'after');
    await flushReasoningStore();
    expect(Object.keys(entriesOnDisk())).toEqual(['c:call_2']);
  });

  it('settings that cannot be read keep the text off the disk', async () => {
    writeFileSync(CONFIG_PATHS.settings, '{broken');
    startReasoningStore();
    rememberReasoning({ tool_calls: [{ id: 'call_1' }] }, 'r');
    await flushReasoningStore();
    expect(existsSync(FILE)).toBe(false);
  });

  it('is started and stopped by the provider module, not in `mcp serve`', async () => {
    const ctx = { container: new ServiceContainer(), events: new EventBus() };
    vi.stubEnv('ROUTERLY_MCP_STDIO', '1');
    await providerModule.start!(ctx);
    rememberReasoning({ tool_calls: [{ id: 'call_1' }] }, 'r');
    await providerModule.stop!();
    expect(existsSync(FILE)).toBe(false);
    vi.unstubAllEnvs();

    await providerModule.start!(ctx);
    rememberReasoning({ tool_calls: [{ id: 'call_2' }] }, 'r');
    await providerModule.stop!();
    expect(Object.keys(entriesOnDisk())).toContain('c:call_2');
  });

  it.each(['SIGTERM', 'SIGINT'])('the pending write happens when the process gets %s, and the process ends', (signal) => {
    const home = join(CONFIG_PATHS.base, `signal-${signal}`);
    const module = fileURLToPath(new URL('./reasoning-replay.ts', import.meta.url));
    const code = `await import('proper-lockfile'); const s = await import(${JSON.stringify(module)}); s.startReasoningStore(); s.rememberReasoning({ tool_calls: [{ id: 'k' }] }, 'kept'); setInterval(() => {}, 1000); process.kill(process.pid, '${signal}')`;
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
      cwd: dirname(module), env: { ...process.env, ROUTERLY_HOME: home }, timeout: 30_000, encoding: 'utf-8',
    });
    expect(child.signal, child.stderr).toBe(signal);
    const file = join(home, 'data', 'reasoning-replay.json');
    expect(JSON.parse(readFileSync(file, 'utf-8')).entries['c:k'].reasoning).toBe('kept');
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});
