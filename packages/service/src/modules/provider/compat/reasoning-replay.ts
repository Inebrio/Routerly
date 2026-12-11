import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { ChatCompletionResponse, Settings, StreamChunk } from '@routerly/shared';
import { writeFileAtomic, writeFileAtomicSync } from '../../../lib/atomic-file.js';
import { foldTextContent } from '../../../lib/message-identity.js';
import { CONFIG_PATHS } from '../../../lib/paths.js';
import { onProcessStop } from '../../../lib/process-stop.js';

/**
 * Round-trip of the reasoning a model produced (ROUT-704). Providers such as DeepSeek and Fireworks want
 * the previous assistant turn's `reasoning_content` back when a tool result continues it, but protocol
 * clients (Anthropic Messages, plain chat) never carry it. The gateway remembers it, keyed by what the
 * client does send back: the tool-call ids, or the text for a turn without tool calls.
 *
 * The store holds CONVERSATION TEXT. It survives a restart in data/reasoning-replay.json (mode 0600):
 * read once at start, written some seconds after a change and when the process stops, each entry
 * expires 24 hours after it was written. With `traceContentRetentionHours: 0` (captured text is never
 * stored) the file is removed and the store stays in memory. A missing or damaged file is an empty
 * store, never an error. On another instance, or when an entry is missing, the profile's fallback
 * applies (see normalizeRequest).
 */
const TTL_MS = 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 2000;
const WRITE_DELAY_MS = 5_000;
const SWEEP_MS = 60_000;
const FILE = CONFIG_PATHS.reasoningReplay;
const FILE_MODE = 0o600;

/** `memoryOnly`: held while the operator kept text off the disk; never written, also if that changes. */
interface Entry { reasoning: string; at: number; memoryOnly?: true }
const store = new Map<string, Entry>();

const textKey = (content: string) => `t:${createHash('sha256').update(content).digest('hex').slice(0, 32)}`;

type Msg = { role?: string; content?: unknown; tool_calls?: { id?: string }[]; [k: string]: unknown };

/** Keys under which the reasoning of an assistant message can be found again. */
function keysOf(m: { content?: unknown; tool_calls?: { id?: string }[] }): string[] {
  const ids = (m.tool_calls ?? []).map(c => c.id).filter((id): id is string => !!id).map(id => `c:${id}`);
  if (ids.length) return ids;
  // The text comes back as a string or as one bare text block (ROUT-673): both find the same entry.
  const text = foldTextContent({ content: m.content }) as { content?: unknown };
  return typeof text.content === 'string' && text.content ? [textKey(text.content)] : [];
}

export function rememberReasoning(message: { content?: unknown; tool_calls?: { id?: string }[] }, reasoning: string | undefined): void {
  if (!reasoning) return;
  const now = Date.now();
  const keys = keysOf(message);
  if (!keys.length) return;
  for (const k of keys) {
    store.delete(k); // re-insert last: Map order doubles as LRU
    store.set(k, { reasoning, at: now });
  }
  prune(now);
  changed();
}

/** Drops the oldest entries while the store is over the limit or they are past the TTL. */
function prune(now: number): boolean {
  const before = store.size;
  for (const [k, v] of store) {
    if (store.size <= MAX_ENTRIES && now - v.at <= TTL_MS) break;
    store.delete(k);
  }
  return store.size !== before;
}

function recall(m: Msg): string | undefined {
  for (const k of keysOf(m)) {
    const e = store.get(k);
    if (e && Date.now() - e.at <= TTL_MS) return e.reasoning;
  }
  return undefined;
}

/**
 * Puts the remembered reasoning in `field` of every assistant message that lacks it. Returns the same
 * array when nothing changes; never overwrites what the client sent. `toolTurnsOnly` skips plain text
 * turns: their key is the text alone, which two conversations can share (ROUT-1046).
 */
export function restoreReasoning<T extends Msg>(messages: T[], field: string, toolTurnsOnly = false): T[] {
  let out: T[] | undefined;
  messages.forEach((m, i) => {
    if (m.role !== 'assistant' || typeof m[field] === 'string' || (toolTurnsOnly && !m.tool_calls?.length)) return;
    const r = recall(m);
    if (r === undefined) return;
    out ??= messages.slice();
    out[i] = { ...m, [field]: r };
  });
  return out ?? messages;
}

/** Remembers the reasoning of a non-streaming chat response. */
export function captureResponse(response: ChatCompletionResponse, field: string): void {
  const m = (response as unknown as { choices?: { message?: Msg }[] })?.choices?.[0]?.message;
  if (m && typeof m[field] === 'string') rememberReasoning(m, m[field] as string);
}

/** Passes stream chunks through unchanged and remembers the reasoning once the stream ends. */
export async function* captureStream(chunks: AsyncIterable<StreamChunk>, field: string): AsyncGenerator<StreamChunk> {
  let reasoning = '';
  let content = '';
  const ids: { id?: string }[] = [];
  try {
    for await (const chunk of chunks) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- provider-specific delta fields
      const d = (chunk as any).choices?.[0]?.delta;
      if (typeof d?.[field] === 'string') reasoning += d[field];
      if (typeof d?.content === 'string') content += d.content;
      for (const c of d?.tool_calls ?? []) if (c?.id) ids.push({ id: c.id });
      yield chunk;
    }
  } finally {
    rememberReasoning({ content, tool_calls: ids }, reasoning);
  }
}

export function clearReasoningStore(): void { store.clear(); }

// ── Persistence ──────────────────────────────────────────────────────────────
// Off until `startReasoningStore` (the provider module's start). `changes` counts the mutations and
// `saved` the last one that reached the disk, so a stop during a write still writes what is missing.

interface ReasoningFile { version: 1; entries: Record<string, { reasoning: string; at: number }> }

let persisting = false;
let changes = 0;
let saved = 0;
let writes: Promise<void> = Promise.resolve();
let writeTimer: NodeJS.Timeout | undefined;
let sweepTimer: NodeJS.Timeout | undefined;
let releaseStopHook: (() => void) | undefined;

function changed(): void {
  changes++;
  if (!persisting || writeTimer) return;
  // Not reset by later changes: under steady traffic the file is still written every WRITE_DELAY_MS.
  writeTimer = setTimeout(() => { writeTimer = undefined; void flushReasoningStore(); }, WRITE_DELAY_MS);
  writeTimer.unref();
}

/** The operator's choice "captured text is never stored". Settings that cannot be read count as that choice. */
function textKeptOffDisk(): boolean {
  try {
    return (JSON.parse(readFileSync(CONFIG_PATHS.settings, 'utf-8')) as Settings).traceContentRetentionHours === 0;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

/** Temporary files a killed process left behind: they hold text too. */
function removeLeftovers(): void {
  try {
    for (const name of readdirSync(dirname(FILE))) {
      if (name.startsWith(`${basename(FILE)}.`) && name.endsWith('.tmp')) rmSync(join(dirname(FILE), name), { force: true });
    }
  } catch { /* no data directory yet */ }
}

/** The body to write now, or null (file removed) when text is kept off the disk. */
function fileBody(): string | null {
  prune(Date.now());
  if (textKeptOffDisk()) {
    for (const e of store.values()) e.memoryOnly = true;
    rmSync(FILE, { force: true });
    return null;
  }
  const entries: ReasoningFile['entries'] = {};
  for (const [k, e] of store) if (!e.memoryOnly) entries[k] = { reasoning: e.reasoning, at: e.at };
  return JSON.stringify({ version: 1, entries } satisfies ReasoningFile);
}

const warnWrite = (err: unknown) => console.warn(`[reasoning] ${FILE} could not be written:`, (err as Error).message);

/** Writes the pending changes, one write at a time. Never rejects: a failed write is retried later. */
export function flushReasoningStore(): Promise<void> {
  writes = writes.then(async () => {
    if (!persisting || changes === saved) return;
    const upTo = changes;
    try {
      const body = fileBody();
      if (body !== null) await writeFileAtomic(FILE, body, FILE_MODE);
      saved = Math.max(saved, upTo);
    } catch (err) {
      warnWrite(err);
    }
  });
  return writes;
}

function flushReasoningStoreSync(): void {
  if (!persisting || changes === saved) return;
  try {
    const body = fileBody();
    if (body !== null) writeFileAtomicSync(FILE, body, FILE_MODE);
    saved = changes;
  } catch (err) {
    warnWrite(err);
  }
}

/** Takes expired text off the disk also when nothing new arrives, and applies a retention set to 0. */
function sweep(): void {
  if (prune(Date.now()) || textKeptOffDisk()) changes++;
  void flushReasoningStore();
}

function load(): void {
  let raw: string;
  try {
    raw = readFileSync(FILE, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`[reasoning] ${FILE} could not be read, starting empty:`, (err as Error).message);
    return;
  }
  try {
    const file = JSON.parse(raw) as ReasoningFile;
    if (file.version !== 1) throw new Error('unknown version');
    const all = Object.entries(file.entries);
    const now = Date.now();
    const kept = all
      .filter(([, e]) => typeof e?.reasoning === 'string' && typeof e.at === 'number' && now - e.at <= TTL_MS)
      .sort((a, b) => a[1].at - b[1].at)
      .slice(-MAX_ENTRIES);
    for (const [k, e] of kept) store.set(k, { reasoning: e.reasoning, at: e.at });
    if (kept.length !== all.length) changed(); // rewrite without what was dropped
  } catch {
    // The parse error is not printed: it quotes the content.
    console.warn(`[reasoning] ${FILE} is damaged, starting with an empty store`);
  }
}

/** Reads the file and keeps it up to date until `stopReasoningStore`. */
export function startReasoningStore(): void {
  if (persisting) return;
  persisting = true;
  removeLeftovers();
  if (textKeptOffDisk()) { changes++; void flushReasoningStore(); } // removes the file
  else load();
  // The service has no graceful shutdown: SIGTERM ends it, so the pending write happens there.
  releaseStopHook = onProcessStop(flushReasoningStoreSync);
  sweepTimer = setInterval(sweep, SWEEP_MS);
  sweepTimer.unref();
}

export async function stopReasoningStore(): Promise<void> {
  if (!persisting) return;
  clearInterval(sweepTimer);
  releaseStopHook?.();
  await flushReasoningStore();
  persisting = false;
  clearTimeout(writeTimer);
  writeTimer = undefined;
}
