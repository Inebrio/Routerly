import { readFileSync } from 'node:fs';
import type { QuotaUnit, ResilienceStore } from '@routerly/shared';
import { writeFileAtomic, writeFileAtomicSync } from '../../lib/atomic-file.js';
import { CONFIG_PATHS } from '../../lib/paths.js';
import { onProcessStop } from '../../lib/process-stop.js';
import {
  allProviderQuota, allProviderReads, forgetProviderQuota, QUOTA_UNITS, restoreProviderQuota, restoreProviderRead,
  type ProviderQuota, type ProviderReadWindow, type QuotaSample,
} from '../budget/provider-quota.js';
import { allThrottle, putThrottle, THROTTLE_KEEP_MS, type ThrottleState } from '../budget/quota-throttle-state.js';
import type { DeclaredPause, InMemoryResilienceStore } from './store.js';

/**
 * What the provider told about an account survives a restart (ROUT-1092): the quota readings per
 * connection (`budget/provider-quota.ts`) and the pauses whose end the provider declared (origin
 * `provider` or `retry-after`), in `data/provider-limits.json`. Since ROUT-1362 also the last read of
 * the provider's own endpoint per connection and its series of samples (section `provider`), and since
 * ROUT-1373 the hysteresis of the `quota-throttle` policy (section `throttle`). Only
 * numbers, window keys, ids and times: no header, no credential, no content. Breakers, lockouts and
 * doubling pauses stay in memory.
 *
 * Read at start (ended pauses dropped), written atomically at most every WRITE_DELAY_MS when it
 * changed, right after a reset or a deleted connection, and when the process stops. A missing file
 * is an empty start; an unreadable or damaged one is an empty start with a warning.
 */

const FILE = CONFIG_PATHS.providerLimits;
const FILE_MODE = 0o600;
const WRITE_DELAY_MS = 5_000;
/** Same bound as a provider reset (`MAX_PAUSE_MS` in provider-quota.ts): an edited file never parks an account for good. */
const MAX_PAUSE_MS = 8 * 86_400_000;

interface ReadingRow { unit: QuotaUnit; limit: number; used: number; resetsAt: number; readAt: number; modelId?: string }
interface PauseRow { level: 'connection' | 'model'; id: string; until: number; origin: DeclaredPause['origin']; window?: string; fault: DeclaredPause['fault'] }
/** A sample is the triple `[at, used, resetsAt]`: a series holds up to a few thousand of them. */
type SampleRow = [number, number, number | null];
interface ProviderRow { readAt: number; windows: Record<string, ProviderReadWindow>; history: Record<string, SampleRow[]> }
interface LimitsFile { version: 1; readings: Record<string, Record<string, ReadingRow>>; pauses: PauseRow[]; provider?: Record<string, ProviderRow>; throttle?: Record<string, Record<string, ThrottleState>> }

let store: InMemoryResilienceStore | undefined;
let lastBody: string | undefined;
let writes: Promise<void> = Promise.resolve();
let timer: NodeJS.Timeout | undefined;
let releaseStopHook: (() => void) | undefined;

function body(): string {
  const readings: LimitsFile['readings'] = {};
  for (const [conn, windows] of allProviderQuota()) {
    if (!windows.size) continue;
    readings[conn] = {};
    for (const [w, q] of windows) {
      readings[conn][w] = { unit: q.unit, limit: q.limit, used: q.used, resetsAt: q.resetsAt.getTime(), readAt: q.readAt, ...(q.modelId !== undefined ? { modelId: q.modelId } : {}) };
    }
  }
  const pauses: PauseRow[] = (store?.declaredPauses() ?? []).map(p => ({
    level: p.key.level, id: p.key.id, until: p.until, origin: p.origin, ...(p.window !== undefined ? { window: p.window } : {}), fault: p.fault,
  }));
  const provider: Record<string, ProviderRow> = {};
  for (const [conn, read] of allProviderReads()) {
    provider[conn] = {
      readAt: read.readAt,
      windows: Object.fromEntries(read.windows),
      history: Object.fromEntries([...read.history].map(([w, series]) => [w, series.map((s): SampleRow => [s.at, s.used, s.resetsAt ?? null])])),
    };
  }
  const throttle = Object.fromEntries([...allThrottle()].map(([conn, states]) => [conn, Object.fromEntries(states)]));
  return JSON.stringify({
    version: 1, readings, pauses,
    ...(Object.keys(provider).length ? { provider } : {}),
    ...(Object.keys(throttle).length ? { throttle } : {}),
  } satisfies LimitsFile);
}

const warnWrite = (err: unknown) => console.warn(`[resilience] ${FILE} could not be written:`, (err as Error).message);

/** Writes the current state when it changed, one write at a time. Never rejects: a failed write is retried at the next tick. */
export function saveProviderLimits(): Promise<void> {
  writes = writes.then(async () => {
    if (!store) return;
    const next = body();
    if (next === lastBody) return;
    try {
      await writeFileAtomic(FILE, next, FILE_MODE);
      lastBody = next;
    } catch (err) {
      warnWrite(err);
    }
  });
  return writes;
}

function saveSync(): void {
  if (!store) return;
  const next = body();
  if (next === lastBody) return;
  try {
    writeFileAtomicSync(FILE, next, FILE_MODE);
    lastBody = next;
  } catch (err) {
    warnWrite(err);
  }
}

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

function toReading(r: Partial<ReadingRow> | null | undefined): ProviderQuota | undefined {
  if (!r || !QUOTA_UNITS.includes(r.unit as QuotaUnit) || !num(r.limit) || !num(r.used) || !num(r.resetsAt) || !num(r.readAt)) return undefined;
  if (r.modelId !== undefined && !str(r.modelId)) return undefined;
  return { unit: r.unit!, limit: r.limit, used: r.used, resetsAt: new Date(r.resetsAt), readAt: r.readAt, ...(r.modelId !== undefined ? { modelId: r.modelId } : {}) };
}

function toPause(p: Partial<PauseRow> | null | undefined, now: number): DeclaredPause | undefined {
  if (!p || (p.level !== 'connection' && p.level !== 'model') || !str(p.id) || !num(p.until) || p.until <= now) return undefined;
  if ((p.origin !== 'provider' && p.origin !== 'retry-after') || (p.fault !== 'rate-limit' && p.fault !== 'quota')) return undefined;
  if (p.window !== undefined && !str(p.window)) return undefined;
  return { key: { level: p.level, id: p.id }, until: Math.min(p.until, now + MAX_PAUSE_MS), origin: p.origin, fault: p.fault, ...(p.window !== undefined ? { window: p.window } : {}) };
}

function toReadWindow(r: Partial<ProviderReadWindow> | null | undefined): ProviderReadWindow | undefined {
  if (!r || !QUOTA_UNITS.includes(r.unit as QuotaUnit) || !num(r.limit) || !num(r.used)) return undefined;
  if (r.resetsAt !== undefined && !num(r.resetsAt)) return undefined;
  return { unit: r.unit!, limit: r.limit, used: r.used, ...(r.resetsAt !== undefined ? { resetsAt: r.resetsAt } : {}), ...(r.derived === true ? { derived: true } : {}) };
}

const toSample = (r: unknown): QuotaSample[] =>
  Array.isArray(r) && num(r[0]) && num(r[1]) ? [{ at: r[0], used: r[1], ...(num(r[2]) ? { resetsAt: r[2] } : {}) }] : [];

function loadProviderReads(section: Record<string, ProviderRow> | undefined): void {
  for (const [conn, row] of Object.entries(section ?? {})) {
    if (!num(row?.readAt)) continue;
    const windows = new Map<string, ProviderReadWindow>();
    for (const [w, r] of Object.entries(row.windows ?? {})) {
      const q = toReadWindow(r);
      if (q) windows.set(w, q);
    }
    const history = new Map<string, QuotaSample[]>();
    for (const [w, series] of Object.entries(row.history ?? {})) {
      const samples = Array.isArray(series) ? series.flatMap(toSample) : [];
      if (samples.length) history.set(w, samples);
    }
    restoreProviderRead(conn, { readAt: row.readAt, windows, history });
  }
}

/** A passed period or an entry nobody uses any more is not worth keeping. */
function loadThrottle(section: LimitsFile['throttle'], now: number): void {
  for (const [conn, states] of Object.entries(section ?? {})) {
    for (const [key, r] of Object.entries(states ?? {})) {
      if (!r || !num(r.grant) || r.grant < 0 || r.grant > 1 || !num(r.changedAt) || !num(r.resetsAt) || !num(r.seenAt)) continue;
      if (r.resetsAt <= now || now - r.seenAt > THROTTLE_KEEP_MS) continue;
      // A change time ahead of the clock (edited file) would freeze the reduction.
      putThrottle(conn, key, { grant: r.grant, changedAt: Math.min(r.changedAt, now), resetsAt: r.resetsAt, seenAt: Math.min(r.seenAt, now) });
    }
  }
}

function load(target: InMemoryResilienceStore): void {
  let raw: string;
  try {
    raw = readFileSync(FILE, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`[resilience] ${FILE} could not be read, starting without saved limits:`, (err as Error).message);
    return;
  }
  try {
    const file = JSON.parse(raw) as Partial<LimitsFile>;
    if (file?.version !== 1) throw new Error('unknown version');
    for (const [conn, windows] of Object.entries(file.readings ?? {})) {
      for (const [w, r] of Object.entries(windows ?? {})) {
        const q = toReading(r);
        if (q) restoreProviderQuota(conn, w, q);
      }
    }
    const now = Date.now();
    for (const p of Array.isArray(file.pauses) ? file.pauses : []) {
      const pause = toPause(p, now);
      if (pause) target.restorePause(pause);
    }
    loadProviderReads(file.provider);
    loadThrottle(file.throttle, now);
    lastBody = raw;
  } catch {
    // The parse error is not printed: it quotes the content.
    console.warn(`[resilience] ${FILE} is damaged, starting without saved limits`);
  }
}

/** Reads the file into `target` and keeps it up to date until `stopLimitsFile`. */
export function startLimitsFile(target: InMemoryResilienceStore): void {
  if (store) return;
  load(target);
  store = target;
  // The service has no graceful shutdown: SIGTERM ends it, so the last write happens there.
  releaseStopHook = onProcessStop(saveSync);
  timer = setInterval(() => void saveProviderLimits(), WRITE_DELAY_MS);
  timer.unref();
}

export async function stopLimitsFile(): Promise<void> {
  if (!store) return;
  clearInterval(timer);
  releaseStopHook?.();
  await saveProviderLimits();
  store = undefined;
  lastBody = undefined;
}

/** A deleted connection: its readings, its pause and the pauses of the models that went with it, in memory and on disk. */
export async function forgetConnectionLimits(target: ResilienceStore | undefined, connectionId: string, modelIds: string[]): Promise<void> {
  forgetProviderQuota(connectionId);
  target?.reset({ level: 'connection', id: connectionId });
  for (const id of modelIds) target?.reset({ level: 'model', id });
  await saveProviderLimits();
}
