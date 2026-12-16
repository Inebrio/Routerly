/**
 * Routing memory of the `llm` policy (ROUT-1407): the turns of a conversation the routing model has already judged, so the
 * next call can repeat them byte for byte as messages (a provider prompt cache then reads them).
 *
 * One state per conversation slot, taken from the turn the conversation cache already identifies (router + token + header, or the
 * chain of user inputs). It holds request text, so it lives in memory only: never on disk, never in a trace or a log. A conversation
 * expires one hour after its last turn; at most 1000 slots are kept (the one least recently written leaves first).
 */
import type { ConversationTurn } from './conversationCache.js';

export interface RoutingEntry {
  /** Number of the turn, in the order the messages were built (the number is in the message itself). */
  turn: number;
  /** Text blocks of the user message exactly as sent (without the final-only block). */
  blocks: string[];
  /** The model the engine chose for the turn. */
  model: string;
}

/** Outcome of a turn as the tracker saw it; shared by every session of one conversation (see `writeRoutingEntry`). */
type Outcomes = Map<number, { text: string; reported: boolean }>;
interface RoutingSession { inputsKey: string; entries: RoutingEntry[]; issued: number; lastTs: number; outcomes: Outcomes }

const ROUTING_TTL_MS = 60 * 60 * 1_000;
const ROUTING_MAX_SESSIONS = 1_000;
const sessions = new Map<string, RoutingSession>();

export interface RoutingMemoryRead {
  /** `new`: nothing usable is remembered; `continued`: the previous turns follow; `compacted`: the register was full and was cut. */
  state: 'new' | 'continued' | 'compacted';
  entries: RoutingEntry[];
  /** Number this turn takes: the repeated turn's own, else the one after the last issued. */
  next: number;
  /** Set when this request repeats the last registered turn (a tool-loop round, a resend): it is answered, not added. */
  repeated?: RoutingEntry;
}

/** The session this turn continues (previous turn) or repeats (same turn again); undefined when none is usable. */
function usable(turn: ConversationTurn, now: number): RoutingSession | undefined {
  const live = (slot: string) => { const s = sessions.get(slot); return s && now - s.lastTs < ROUTING_TTL_MS ? s : undefined; };
  // The turn's own slot first: a resend of the same turn without a header is found there, not at the previous turn's slot.
  const repeat = live(turn.storeSlot);
  if (repeat?.inputsKey === turn.inputsKey) return repeat;
  const previous = live(turn.lookupSlot);
  return previous?.inputsKey === turn.expectedKey ? previous : undefined;
}

/** Cut to half the length when the register is full. */
function halved(entries: RoutingEntry[], memoryCount: number): RoutingEntry[] {
  return entries.length >= memoryCount ? entries.slice(entries.length - Math.floor(memoryCount / 2)) : entries;
}

/** What the register holds for this turn. Changes nothing: route_preview and simulations read through it too. */
export function readRoutingMemory(turn: ConversationTurn, memoryCount: number, now = Date.now()): RoutingMemoryRead {
  const s = usable(turn, now);
  if (!s || s.entries.length === 0) return { state: 'new', entries: [], next: (s?.issued ?? 0) + 1 };
  if (s.inputsKey === turn.inputsKey) {
    const repeated = s.entries[s.entries.length - 1]!;
    return { state: 'continued', entries: s.entries.slice(0, -1), next: repeated.turn, repeated };
  }
  const entries = halved(s.entries, memoryCount);
  return { state: entries === s.entries ? 'continued' : 'compacted', entries, next: s.issued + 1 };
}

/**
 * Reserves the number of this turn when its message is built, so two turns decided at the same time get different numbers.
 * A turn whose call then fails leaves its number unused.
 */
export function claimRoutingTurn(turn: ConversationTurn, now = Date.now()): number {
  let s = usable(turn, now);
  if (!s) {
    s = { inputsKey: turn.inputsKey, entries: [], issued: 0, lastTs: now, outcomes: new Map() };
    sessions.set(turn.storeSlot, s);
  }
  s.issued = Math.max(s.issued, s.entries[s.entries.length - 1]?.turn ?? 0) + 1;
  return s.issued;
}

/**
 * Adds the entry of the turn to its conversation, under the slot of this turn (without a header every turn has its own; the slot
 * of the previous turn stays until it expires, because a turn decided in parallel still reads it).
 * The turn claimed its number first, so whatever is live in its slot now is this conversation's (a turn decided at the same time
 * may have added its own entry since).
 */
export function writeRoutingEntry(turn: ConversationTurn, entry: RoutingEntry, memoryCount: number, now = Date.now()): void {
  const found = sessions.get(turn.lookupSlot);
  const base = found && now - found.lastTs < ROUTING_TTL_MS ? found : undefined;
  const entries = [...halved(base?.entries ?? [], memoryCount), entry];
  // One outcomes map per conversation, passed on by reference: an outcome that settles after the next turn was decided is still found.
  const outcomes = base?.outcomes ?? sessions.get(turn.storeSlot)?.outcomes ?? new Map();
  sessions.set(turn.storeSlot, { inputsKey: turn.inputsKey, entries, issued: Math.max(base?.issued ?? 0, entry.turn), lastTs: now, outcomes });
  for (const [slot, st] of sessions) if (now - st.lastTs >= ROUTING_TTL_MS) sessions.delete(slot);
  if (sessions.size > ROUTING_MAX_SESSIONS) {
    const oldest = [...sessions].sort((a, b) => a[1].lastTs - b[1].lastTs).slice(0, sessions.size - ROUTING_MAX_SESSIONS);
    for (const [slot] of oldest) sessions.delete(slot);
  }
}

/**
 * The tracker's word on how a written turn ended (ROUT-1408): `ok`, `error <status>`, `fallback <model>`, `aborted`.
 * Never touches the entry of the turn. The last word wins until the outcome has been reported; after that, and for a conversation
 * that is gone (restart, expiry), it is ignored.
 */
export function recordRoutingOutcome(turn: ConversationTurn, text: string, now = Date.now()): void {
  const s = sessions.get(turn.storeSlot);
  const n = turn.routingEntry?.entry.turn;
  if (!s || n === undefined || now - s.lastTs >= ROUTING_TTL_MS) return;
  if (s.outcomes.get(n)?.reported) return;
  s.outcomes.set(n, { text, reported: false });
}

/**
 * Block A of the message of turn `number`: the outcomes settled so far of the turns before it, each reported once (`consume`;
 * a simulation only looks). A turn decided before an earlier one closed does not get it: the outcome goes to a later turn.
 */
export function routingOutcomesBlock(turn: ConversationTurn, number: number, consume: boolean, now = Date.now()): string | undefined {
  const s = usable(turn, now);
  if (!s) return undefined;
  const lines: string[] = [];
  for (const [n, o] of [...s.outcomes].sort((a, b) => a[0] - b[0])) {
    if (n >= number || o.reported) continue;
    lines.push(`turn ${n}: ${o.text}`);
    if (consume) o.reported = true;
  }
  return lines.length ? `<outcomes>\n${lines.join('\n')}\n</outcomes>` : undefined;
}

/** Test support: forget every conversation. */
export function resetRoutingMemoryForTests(): void { sessions.clear(); }

// ── Tool-loop pinning (keepModelInToolLoop) ─────────────────────────────────
// A tool loop re-sends the same conversation: the user turn, then assistant tool calls and tool
// results. The turn is identified by a hash of the messages up to its anchor (the last user message
// with new input that carries no tool result), so every round of a turn gets the same key and
// clients that send no conversation id (Open WebUI) are covered too. Every lane is read the same way:
// chat sends a `tool` message, /v1/messages sends `tool_result` blocks, /v1/responses is converted to
// chat before routing (ROUT-1030). The state is read once, on the request as received (ROUT-1074),
// before any processor rewrites the messages.
//
// The memory is written after the round has been served (by the model that answered), so a failed
// candidate is never remembered. It survives a restart: data/tool-loop.json, written atomically,
// each entry expires one hour after its last use (sliding TTL).
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { writeFileAtomic } from '../../lib/atomic-file.js';
import { foldTextContent } from '../../lib/message-identity.js';
import { CONFIG_PATHS } from '../../lib/paths.js';
import { stripSystemReminders } from './request-content.js';
import type { CallDecision } from './call-config.js';
import type { CallEffortReason, CallLevel } from '@routerly/shared';

/** What a turn keeps from its first round: the model that answered, and the call decision it ran with. */
export interface RememberedCall {
  tier: CallDecision['tier'];
  source: CallDecision['source'];
  desired: CallDecision['desired'];
  valuesCombined?: true;
}
export interface RememberedRound {
  /** keepModelInToolLoop: the model that served the turn (absent when only the effort is remembered). */
  model?: string;
  /** null when the round ran without a call configuration. */
  call?: RememberedCall | null;
  /** fixedEffortPerTask (ROUT-1132): the effort the task runs with; null = the task runs with no effort. */
  effort?: CallLevel | null;
  ts: number;
}
/** How a round writes the task's effort: `replace` it, or write it only `if_absent` (no live value yet). */
export type EffortWrite = 'replace' | 'if_absent';

/**
 * The write rule of each reason (ROUT-1132): a round that opens the task, or decides again because the remembered
 * value is no longer admitted, replaces it; a round that found nothing writes only if no parallel round wrote
 * first; a round that reused it writes nothing (its use already slid the TTL).
 */
export function effortWriteFor(reason: CallEffortReason | undefined): EffortWrite | undefined {
  if (reason === 'first_round' || reason === 'changed') return 'replace';
  return reason === 'not_remembered' ? 'if_absent' : undefined;
}

const EFFORT_VALUES = new Set<unknown>([null, 'low', 'medium', 'high']);
export interface ToolLoopState {
  /** The last segment carries a tool result: the client is continuing a tool-call loop. */
  continuation: boolean;
  /** Turn key; undefined when the request has no anchor (nothing to remember or recall). */
  key?: string;
}

const TOOL_LOOP_TTL_MS = 60 * 60 * 1_000; // 1 hour, sliding
const TOOL_LOOP_MAX_ENTRIES = 10_000;
const TOOL_LOOP_FILE = CONFIG_PATHS.toolLoop;

export type LoopMessage = { role?: string; content?: unknown };
export type LoopRequest = { messages?: LoopMessage[] };

const REMINDER_TAG = '<system-reminder>';
/** Blocks that carry new user input on their own (an image or a file, no text needed). */
const INPUT_BLOCK_TYPES = new Set(['image', 'image_url', 'document', 'file', 'input_file']);

type Block = { type?: unknown; text?: unknown };

function isReminderOnlyText(b: unknown): boolean {
  if (!b || typeof b !== 'object') return false;
  const block = b as Block;
  return block.type === 'text' && typeof block.text === 'string'
    && block.text.includes(REMINDER_TAG) && stripSystemReminders(block.text) === '';
}

/** A user message carries new input when it has non-reminder text or an image/file block. */
export function carriesNewInput(content: unknown): boolean {
  if (typeof content === 'string') return content.includes(REMINDER_TAG) ? stripSystemReminders(content) !== '' : content !== '';
  if (!Array.isArray(content)) return false;
  return content.some(b => {
    if (!b || typeof b !== 'object') return false;
    const block = b as Block;
    if (block.type === 'text') return typeof block.text === 'string' && stripSystemReminders(block.text) !== '';
    return typeof block.type === 'string' && INPUT_BLOCK_TYPES.has(block.type);
  });
}

/** A tool result: a `tool` message (chat, Responses) or a `tool_result` block (/v1/messages). */
export function hasToolResult(m: LoopMessage): boolean {
  if (m.role === 'tool') return true;
  return Array.isArray(m.content) && m.content.some(b => (b as Block | null)?.type === 'tool_result');
}

/**
 * The loop state of a request. Continuation: the segment after the last assistant message (the
 * current round's input) holds a tool result, whatever text or image travels with it (reminders,
 * a view_image output, a user note). The anchor is the last user message with new input that is
 * not a tool result, searched before the current segment in a continuation: the start of the turn.
 */
export function toolLoopState(request: LoopRequest, routerId: string, tokenId: string | undefined): ToolLoopState {
  const msgs = request.messages ?? [];
  let lastAssistant = -1;
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]!.role === 'assistant') { lastAssistant = i; break; }
  }
  const continuation = msgs.slice(lastAssistant + 1).some(hasToolResult);
  const limit = continuation ? lastAssistant : msgs.length - 1;
  let anchor = -1;
  for (let i = limit; i >= 0; i--) {
    const m = msgs[i]!;
    if (m.role === 'user' && !hasToolResult(m) && carriesNewInput(m.content)) { anchor = i; break; }
  }
  if (anchor < 0) return { continuation };
  const turn = foldTextContent(msgs.slice(0, anchor + 1).map(normalizeForKey));
  const h = createHash('sha1').update(JSON.stringify(turn)).digest('hex');
  return { continuation, key: `${routerId}:${tokenId ?? '-'}:${h}` };
}

/**
 * The short, shareable fingerprint of a task: the first 12 hex digits of the hash in its turn key.
 * Trace events carry it so the steps of one task can be matched; it holds no router or token id
 * and no conversation text.
 */
export function toolLoopTask(key: string): string {
  return key.slice(key.lastIndexOf(':') + 1).slice(0, 12);
}

/**
 * Normalises what changes between rounds without changing the turn: reminders added by the
 * client, `cache_control` markers that move to the last blocks. The change between string and text
 * block content is folded afterwards (`foldTextContent`). Other content is kept as is.
 */
export function normalizeForKey(v: unknown): unknown {
  if (typeof v === 'string') return v.includes(REMINDER_TAG) ? stripSystemReminders(v) : v;
  if (Array.isArray(v)) return v.filter(b => !isReminderOnlyText(b)).map(normalizeForKey);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) {
      if (k !== 'cache_control') out[k] = normalizeForKey(val);
    }
    return out;
  }
  return v;
}

// ── Persistence ──────────────────────────────────────────────────────────────
// A single process owns the file: the map is loaded once, every change is written through a
// queue (one write at a time, each writing the map as it is when its turn comes).

interface ToolLoopFile { version: 1; entries: Record<string, RememberedRound> }

let loopStore: Promise<Map<string, RememberedRound>> | undefined;
let writes: Promise<void> = Promise.resolve();

async function readLoopFile(): Promise<Map<string, RememberedRound>> {
  const cutoff = Date.now() - TOOL_LOOP_TTL_MS;
  const map = new Map<string, RememberedRound>();
  let raw: string;
  try {
    raw = await readFile(TOOL_LOOP_FILE, 'utf-8');
  } catch {
    return map; // no file yet: nothing remembered
  }
  try {
    const parsed = JSON.parse(raw) as Partial<ToolLoopFile>;
    for (const [key, e] of Object.entries(parsed.entries ?? {})) {
      const valid = typeof e?.model === 'string' || (e?.effort !== undefined && EFFORT_VALUES.has(e.effort));
      if (valid && typeof e.ts === 'number' && e.ts >= cutoff) map.set(key, e);
    }
  } catch {
    // A damaged file is not a reason to stop routing: the turns are routed again.
  }
  return map;
}

/**
 * Id of the turn a client call belongs to (`UsageRecord.taskId`, ROUT-1135): the same
 * key as the tool-loop pin, hashed and truncated, so no text can be read back from it.
 * Undefined when the request carries no user turn (no message history).
 */
export function turnTaskId(routerId: string, tokenId: string | undefined, request: unknown): string | undefined {
  const messages = (request as { messages?: unknown } | null | undefined)?.messages;
  // Runs before validation: anything that is not a list of objects has no turn.
  if (!Array.isArray(messages) || !messages.every(m => m !== null && typeof m === 'object')) return undefined;
  const { key } = toolLoopState({ messages: messages as LoopMessage[] }, routerId, tokenId);
  return key ? createHash('sha256').update(key).digest('hex').slice(0, 16) : undefined;
}

function loopMap(): Promise<Map<string, RememberedRound>> {
  loopStore ??= readLoopFile();
  return loopStore;
}

function persist(map: Map<string, RememberedRound>): Promise<void> {
  const cutoff = Date.now() - TOOL_LOOP_TTL_MS;
  for (const [k, e] of map) if (e.ts < cutoff) map.delete(k);
  if (map.size > TOOL_LOOP_MAX_ENTRIES) {
    const oldest = [...map.entries()].sort((a, b) => a[1].ts - b[1].ts);
    for (const [k] of oldest.slice(0, map.size - TOOL_LOOP_MAX_ENTRIES)) map.delete(k);
  }
  const body: ToolLoopFile = { version: 1, entries: Object.fromEntries(map) };
  const next = writes.then(() => writeFileAtomic(TOOL_LOOP_FILE, JSON.stringify(body), 0o600));
  writes = next.catch(() => {});
  return next;
}

// ── Remember / recall ────────────────────────────────────────────────────────

/**
 * Records what a round of the turn `key` identifies leaves for the next ones: the model (and call decision) that
 * served it, and/or the task's effort. What the round does not write is kept from a live entry.
 */
export async function rememberToolLoopRound(
  key: string,
  round: { model?: string; call?: RememberedCall | null; effort?: { value: CallLevel | null; write: EffortWrite } },
): Promise<void> {
  const map = await loopMap();
  const now = Date.now();
  const prev = map.get(key);
  const live = prev && prev.ts >= now - TOOL_LOOP_TTL_MS ? prev : undefined;
  const next: RememberedRound = { ...live, ts: now };
  if (round.model !== undefined) { next.model = round.model; next.call = round.call ?? null; }
  if (round.effort && (round.effort.write === 'replace' || live?.effort === undefined)) next.effort = round.effort.value;
  map.set(key, next);
  await persist(map);
}

/**
 * The round remembered for `key`, if still inside the TTL. A hit slides the TTL forward, except with
 * `touch: false` (route_preview: it reads, it never extends the memory nor writes the file).
 */
export async function recallToolLoopRound(key: string | undefined, opts: { touch?: boolean } = {}): Promise<RememberedRound | undefined> {
  if (!key) return undefined;
  const map = await loopMap();
  const e = map.get(key);
  if (!e || e.ts < Date.now() - TOOL_LOOP_TTL_MS) return undefined;
  if (opts.touch === false) return { ...e };
  e.ts = Date.now();
  await persist(map);
  return e;
}

/** Remember, by request body (tests and callers without a precomputed state). */
export async function rememberToolLoopModel(routerId: string, tokenId: string | undefined, request: LoopRequest, model: string): Promise<void> {
  const { key } = toolLoopState(request, routerId, tokenId);
  if (key) await rememberToolLoopRound(key, { model, call: null });
}

/** The model remembered for the turn of this request, if any. */
export async function recallToolLoopModel(routerId: string, tokenId: string | undefined, request: LoopRequest): Promise<string | undefined> {
  return (await recallToolLoopRound(toolLoopState(request, routerId, tokenId).key))?.model;
}

/** Continuation check on a request body (no anchor needed). */
export function isToolLoopContinuation(request: LoopRequest): boolean {
  return toolLoopState(request, '', undefined).continuation;
}

/**
 * A round that only continues the turn: a tool result and no new user input after the last assistant message,
 * with a turn anchor. A user text or image travelling with the tool result makes it a round to judge (ROUT-1416).
 */
export function continuesWithoutNewInput(request: LoopRequest, routerId: string, tokenId: string | undefined): boolean {
  const state = toolLoopState(request, routerId, tokenId);
  if (!state.continuation || !state.key) return false;
  const msgs = request.messages ?? [];
  let lastAssistant = -1;
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]!.role === 'assistant') { lastAssistant = i; break; }
  }
  return !msgs.slice(lastAssistant + 1).some(m => m.role === 'user' && carriesNewInput(m.content));
}

/** Test support: forget the in-memory copy so the next call reads the file again (a restart). */
export function resetToolLoopStoreForTests(): void {
  loopStore = undefined;
  writes = Promise.resolve();
}
