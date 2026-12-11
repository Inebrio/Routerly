import { providersConf, type ProviderConnection, type ProviderId, type ProviderReadError, type ProviderReadStatus, type QuotaUnit } from '@routerly/shared';
import { readConfig } from '../config/loader.js';
import {
  allProviderReads, forgetProviderRead, getProviderRead, providerReadGeneration, QUOTA_UNITS, recordProviderRead, type ReaderReading,
} from './provider-quota.js';
import { PROVIDER_MIN_INTERVAL_SEC, providerIntervalSec, providerMaxAgeSec, providerQuotaSource } from './quota-source.js';

/**
 * Reads of the provider's own quota endpoint (ROUT-1362): one read per connection, shared by every
 * router, on a timer and never per request. A failure backs off and keeps the last value, which
 * expires on its own (`providerQuotaSource`). Only a fixed error category is kept and logged:
 * never the provider's text, never a credential.
 */

export interface QuotaReader {
  supports(connection: ProviderConnection): boolean;
  read(connection: ProviderConnection, signal: AbortSignal): Promise<ReaderReading[]>;
}

/** What a reader throws to name the failure; anything else is classified by `categoryOf`. */
export class QuotaReadError extends Error {
  constructor(readonly category: ProviderReadError) {
    super(category);
  }
}

const TICK_MS = 5_000;
const TIMEOUT_MS = 10_000;
const MAX_BACKOFF_SEC = 900;
const MAX_WINDOWS = 20;

const readers: QuotaReader[] = [];

export function registerQuotaReader(reader: QuotaReader): () => void {
  readers.push(reader);
  return () => { const i = readers.indexOf(reader); if (i >= 0) readers.splice(i, 1); };
}

interface Poll {
  generation: number;
  nextReadAt: number;
  lastAttemptAt?: number;
  failures: number;
  error: ProviderReadError | null;
  running?: Promise<void>;
  abort?: AbortController;
}

const polls = new Map<string, Poll>();
let timer: NodeJS.Timeout | undefined;

const enabled = (c: ProviderConnection) => c.enabled !== false && c.quota?.provider?.enabled === true;
const readerFor = (c: ProviderConnection) => readers.find(r => r.supports(c));

/** A provider the descriptors can promise a read for: a reader answers a connection with a key at its default address. */
export function hasQuotaReader(providerId: ProviderId): boolean {
  const endpoint = (providersConf as Record<string, { endpoint?: string }>)[providerId]?.endpoint;
  return !!readerFor({ providerId, endpoint, credentials: { apiKey: 'probe' } } as unknown as ProviderConnection);
}

/** The poll state of the connection's current account: a forgotten one (new credentials) starts afresh. */
function currentPoll(connectionId: string): Poll | undefined {
  const poll = polls.get(connectionId);
  return poll?.generation === providerReadGeneration(connectionId) ? poll : undefined;
}

const amount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** The reader's answer, copied field by field: nothing else a reader returns reaches the store. Empty = the account has no window. */
function checked(out: unknown): ReaderReading[] {
  if (!Array.isArray(out) || out.length > MAX_WINDOWS) throw new QuotaReadError('invalid_response');
  const seen = new Set<string>();
  return out.map(item => {
    const { window, unit, limit, used, remaining, resetsAt } = (item ?? {}) as Partial<Record<'window' | 'unit' | 'limit' | 'used' | 'remaining' | 'resetsAt', unknown>>;
    const valid = typeof window === 'string' && /^[a-z0-9_-]{1,60}$/.test(window) && !seen.has(window)
      && QUOTA_UNITS.includes(unit as QuotaUnit)
      && (remaining === undefined ? amount(limit) && limit > 0 && amount(used) : amount(remaining) && (limit === undefined || (amount(limit) && limit > 0)))
      && (resetsAt === undefined || (typeof resetsAt === 'string' && !Number.isNaN(Date.parse(resetsAt))));
    if (!valid) throw new QuotaReadError('invalid_response');
    seen.add(window);
    return {
      window, unit, ...(remaining === undefined ? { used } : { remaining }),
      ...(limit !== undefined ? { limit } : {}), ...(resetsAt !== undefined ? { resetsAt } : {}),
    } as ReaderReading;
  });
}

function categoryOf(err: unknown): ProviderReadError {
  if (err instanceof QuotaReadError) return err.category;
  const name = (err as { name?: unknown } | null)?.name;
  if (name === 'AbortError' || name === 'TimeoutError') return 'timeout';
  // `fetch` fails with a TypeError that carries the cause.
  if (err instanceof TypeError && err.cause !== undefined) return 'network';
  return 'invalid_response';
}

async function run(connection: ProviderConnection, reader: QuotaReader, poll: Poll): Promise<void> {
  const { id, quota } = connection;
  const abort = new AbortController();
  poll.abort = abort;
  poll.lastAttemptAt = Date.now();
  const timeout = setTimeout(() => abort.abort(new QuotaReadError('timeout')), TIMEOUT_MS);
  // A reader that ignores the signal must not hold the connection's next reads.
  const aborted = new Promise<never>((_, reject) => abort.signal.addEventListener('abort', () => reject(abort.signal.reason), { once: true }));
  const intervalSec = providerIntervalSec(quota?.provider);
  /** Stopped, or the account changed while reading: the answer belongs to nobody. */
  const discarded = () => polls.get(id) !== poll || providerReadGeneration(id) !== poll.generation;
  try {
    const windows = checked(await Promise.race([reader.read(connection, abort.signal), aborted]));
    if (discarded()) return;
    recordProviderRead(id, windows, quota?.provider?.historyHours);
    poll.failures = 0;
    poll.error = null;
    poll.nextReadAt = Date.now() + intervalSec * 1000;
  } catch (err) {
    if (discarded()) return;
    const category = categoryOf(err);
    if (category !== poll.error) console.warn(`[quota] connection ${id}: ${category}`);
    poll.failures++;
    poll.error = category;
    poll.nextReadAt = Date.now() + Math.min(intervalSec * 2 ** (poll.failures - 1), Math.max(MAX_BACKOFF_SEC, intervalSec)) * 1000;
  } finally {
    clearTimeout(timeout);
    delete poll.running;
    delete poll.abort;
  }
}

/** The connection's poll state, created on first use. */
function pollOf(connection: ProviderConnection): Poll {
  const { id } = connection;
  let poll = currentPoll(id);
  if (!poll) {
    // A value read back from the file keeps the minimum interval across a restart.
    const last = getProviderRead(id)?.readAt;
    poll = {
      generation: providerReadGeneration(id), failures: 0, error: null,
      nextReadAt: last === undefined ? 0 : last + providerIntervalSec(connection.quota?.provider) * 1000,
      ...(last === undefined ? {} : { lastAttemptAt: last }),
    };
    polls.set(id, poll);
  }
  return poll;
}

/** Reads the connection when it is due; a read already running is the answer for every caller. */
export function readProviderQuota(connection: ProviderConnection): Promise<void> {
  const reader = enabled(connection) ? readerFor(connection) : undefined;
  if (!reader) return Promise.resolve();
  const poll = pollOf(connection);
  if (poll.running) return poll.running;
  if (Date.now() < poll.nextReadAt) return Promise.resolve();
  poll.running = run(connection, reader, poll);
  return poll.running;
}

/**
 * A read asked now (ROUT-1369): it does not wait for the interval or for the backoff of an error,
 * except `rate_limited`, and never comes within the minimum interval of the last attempt.
 * True = a read was made or joined.
 */
export async function refreshProviderQuota(connection: ProviderConnection): Promise<boolean> {
  const reader = enabled(connection) ? readerFor(connection) : undefined;
  if (!reader) return false;
  const poll = pollOf(connection);
  if (!poll.running) {
    const notBefore = poll.error === 'rate_limited' ? poll.nextReadAt : (poll.lastAttemptAt ?? -Infinity) + PROVIDER_MIN_INTERVAL_SEC * 1000;
    if (Date.now() < notBefore) return false;
    poll.running = run(connection, reader, poll);
  }
  await poll.running;
  return true;
}

/** One round: reads what is due, forgets what was deleted or turned off. */
export async function pollProviderQuota(): Promise<void> {
  let connections: ProviderConnection[];
  try {
    connections = await readConfig('connections');
  } catch {
    return; // unreadable configuration: skip the round, forget nothing
  }
  const on = connections.filter(enabled);
  const keep = new Set(on.map(c => c.id));
  for (const id of new Set([...allProviderReads().keys(), ...polls.keys()])) {
    if (keep.has(id)) continue;
    forgetProviderRead(id);
    polls.delete(id);
  }
  await Promise.all(on.map(c => readProviderQuota(c)));
}

export function providerReadStatus(connection: ProviderConnection, now = new Date()): ProviderReadStatus {
  const supported = !!readerFor(connection);
  const idle = { lastReadAt: null, nextReadAt: null, errorCategory: null, supported };
  if (!enabled(connection)) return { state: 'disabled', ...idle };
  if (!supported) return { state: 'unsupported', ...idle };
  const read = getProviderRead(connection.id);
  const poll = currentPoll(connection.id);
  const readings = providerQuotaSource.readings({ connectionId: connection.id, quota: connection.quota! }, now);
  // A successful read with no window (a key without a cap) stays current for the same time as one with windows.
  const valid = readings.length
    ? readings.some(r => Date.parse(r.validUntil!) > now.getTime())
    : read !== undefined && read.readAt + providerMaxAgeSec(connection.quota?.provider) * 1000 > now.getTime();
  return {
    state: !read ? 'unavailable' : valid ? 'ok' : 'stale',
    lastReadAt: read ? new Date(read.readAt).toISOString() : null,
    nextReadAt: poll?.nextReadAt ? new Date(poll.nextReadAt).toISOString() : null,
    errorCategory: poll?.error ?? null,
    supported,
  };
}

export function startProviderPoller(): void {
  if (timer) return;
  timer = setInterval(() => {
    pollProviderQuota().catch(err => console.warn('[quota] provider poll failed:', (err as Error).name));
  }, TICK_MS);
  timer.unref();
}

/** Stops the timer, aborts the reads in flight and drops the poll state (the readings stay). */
export function stopProviderPoller(): void {
  clearInterval(timer);
  timer = undefined;
  const running = [...polls.values()];
  polls.clear();
  for (const p of running) p.abort?.abort(new QuotaReadError('timeout'));
}
