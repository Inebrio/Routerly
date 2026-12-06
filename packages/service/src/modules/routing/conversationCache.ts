/**
 * Conversation cache memory (ROUT-1108): which model last held a conversation's context in
 * prompt cache, and how many tokens it held. A call that reaches another model within the cache
 * TTL rewrites that context: the call carries a `cacheSwitch` in its usage record.
 *
 * Identity: `x-routerly-conversation-id` when the client sends it; otherwise the sequence of the
 * user inputs of the conversation (the same normalisation as the tool-loop pin, so reminders and
 * cache markers do not change it). A history that the compactor rewrote is not remembered, so it
 * never produces a switch.
 *
 * The state is written by the usage tracker from the real counters of the answered call (cache
 * read plus cache write), and read when the request comes in (`beginConversationTurn`, `ingress`) so the record of a
 * call that switched can say what the previous model had cached.
 */
import { createHash } from 'node:crypto';
import { foldTextContent } from '../../lib/message-identity.js';
import { ratesFor } from '../../lib/cost.js';
import type { CacheSwitchStat, ModelConfig } from '@routerly/shared';
import {
  carriesNewInput,
  isToolLoopContinuation,
  normalizeForKey,
  type LoopRequest,
} from './routingMemoryStore.js';

/** Anthropic prompt cache lives 5 minutes, or 1 hour when the request asks for it with `cache_control.ttl`. */
export const CACHE_TTL_DEFAULT_MS = 5 * 60 * 1_000;
export const CACHE_TTL_ONE_HOUR_MS = 60 * 60 * 1_000;
const MAX_TTL_MS = CACHE_TTL_ONE_HOUR_MS;

interface ModelContext {
  /** Cached tokens of this model's last call: cache read plus cache write. */
  contextTokens: number;
  ts: number;
}

interface ConversationState {
  /** Key of the user inputs the last call answered (see `inputsKey`). */
  inputsKey: string;
  lastModel: string;
  lastTs: number;
  ttlMs: number;
  byModel: Map<string, ModelContext>;
}

const store = new Map<string, ConversationState>();

/** What is known about the conversation of a request before its call is made. */
export interface ConversationTurn {
  /** Where the state is written after the call. */
  storeSlot: string;
  /** Key of the user inputs up to and including this call's input: the state the next call expects. */
  inputsKey: string;
  /** TTL the request asks for (5 minutes, or 1 hour with `cache_control.ttl: "1h"`). */
  ttlMs: number;
  /** The model that held the context in cache, when that cache is still within its TTL. */
  prior?: { model: string; contextTokens: number };
}

function digest(v: unknown): string {
  return createHash('sha1').update(JSON.stringify(v)).digest('hex');
}

/** Input of each user turn so far, in order: the identity of a conversation without an id. */
function userInputs(messages: { role?: string; content?: unknown }[]): unknown[] {
  return foldTextContent(messages
    .filter(m => m.role === 'user' && carriesNewInput(m.content))
    .map(m => ({ content: normalizeForKey(m.content) }))) as unknown[];
}

/** TTL the request asks for: one hour when a `cache_control` marker declares `ttl: "1h"`. */
export function requestCacheTtlMs(request: unknown): number {
  return /"cache_control"\s*:\s*\{[^{}]*"ttl"\s*:\s*"1h"/.test(JSON.stringify(request ?? null))
    ? CACHE_TTL_ONE_HOUR_MS
    : CACHE_TTL_DEFAULT_MS;
}

function pruneOlderThanMaxTtl(now: number): void {
  for (const [key, state] of store) {
    if (now - state.lastTs >= MAX_TTL_MS) store.delete(key);
  }
}

/**
 * Reads what is known about the conversation of this request before the call. Returns undefined
 * when the request has no user input to identify the conversation by.
 */
export function beginConversationTurn(
  routerId: string,
  tokenId: string | undefined,
  conversationId: string | undefined,
  request: LoopRequest,
  now = Date.now(),
): ConversationTurn | undefined {
  const inputs = userInputs(request.messages ?? []);
  if (inputs.length === 0) return undefined;

  const current = digest(inputs);
  // A tool round continues the input of the turn it belongs to; a new turn follows the previous input.
  const expected = isToolLoopContinuation(request) ? current : digest(inputs.slice(0, -1));
  const base = `${routerId}:${tokenId ?? '-'}`;
  const storeSlot = conversationId ? `${base}:c:${conversationId}` : `${base}:h:${current}`;
  const lookupSlot = conversationId ? storeSlot : `${base}:h:${expected}`;

  const state = store.get(lookupSlot);
  const ttlMs = requestCacheTtlMs(request);
  const turn: ConversationTurn = { storeSlot, inputsKey: current, ttlMs };
  if (state && state.inputsKey === expected && now - state.lastTs < state.ttlMs) {
    const last = state.byModel.get(state.lastModel);
    if (last && last.contextTokens > 0) turn.prior = { model: state.lastModel, contextTokens: last.contextTokens };
  }
  return turn;
}

/**
 * Remembers the call that was answered: the model, and the cached tokens its counters report.
 * A compacted history is forgotten, so the next call of that conversation starts clean.
 */
export function settleConversationTurn(
  turn: ConversationTurn,
  call: { model: string; cacheTokens: number; compacted: boolean },
  now = Date.now(),
): void {
  if (call.compacted) {
    store.delete(turn.storeSlot);
    return;
  }
  pruneOlderThanMaxTtl(now);
  const state = store.get(turn.storeSlot) ?? {
    inputsKey: turn.inputsKey, lastModel: call.model, lastTs: now, ttlMs: turn.ttlMs, byModel: new Map<string, ModelContext>(),
  };
  state.inputsKey = turn.inputsKey;
  state.lastModel = call.model;
  state.lastTs = now;
  state.ttlMs = turn.ttlMs;
  state.byModel.set(call.model, { contextTokens: call.cacheTokens, ts: now });
  store.set(turn.storeSlot, state);
}

export interface SwitchInput {
  /** Model of the record that was answered. */
  model: ModelConfig;
  inputTokens: number;
  cachedInputTokens: number;
  cacheCreationInputTokens: number;
  tokensUnknown: boolean;
}

/**
 * The `cacheSwitch` of a call that moved the conversation to another model, or undefined. The
 * rewritten part is the input the call did not read from cache, capped at what the previous
 * model had cached; its cost is priced at this model's input rate (cache write rate when the
 * provider reports writes).
 */
export function cacheSwitchOf(turn: ConversationTurn | undefined, call: SwitchInput): CacheSwitchStat | undefined {
  const prior = turn?.prior;
  if (!prior || prior.model === call.model.id) return undefined;
  if (call.tokensUnknown) {
    return { fromModel: prior.model, contextTokens: prior.contextTokens, rewrittenTokens: null, cost: null, reason: 'model_change' };
  }
  const rewrittenTokens = Math.max(0, Math.min(prior.contextTokens, call.inputTokens - call.cachedInputTokens));
  let cost: number | null = null;
  if (call.model.cost != null) {
    const rates = ratesFor(call.model.cost, call.inputTokens);
    const rate = call.cacheCreationInputTokens > 0 ? (rates.cacheWritePerMillion ?? rates.inputPerMillion) : rates.inputPerMillion;
    cost = Math.round((rewrittenTokens / 1_000_000) * rate * 1_000_000_000) / 1_000_000_000;
  }
  return { fromModel: prior.model, contextTokens: prior.contextTokens, rewrittenTokens, cost, reason: 'model_change' };
}

/** Test support: forget every conversation. */
export function resetConversationCache(): void {
  store.clear();
}
