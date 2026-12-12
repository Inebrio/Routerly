/**
 * Time-of-day prices (ROUT-1041): which price window applies at an instant, when the applied price
 * changes next, and the one validation used by the API, connections and catalog sync.
 *
 * Windows are local clock times of their IANA timezone. A non-existent local hour (DST spring forward)
 * is skipped; a repeated one (fall back) counts twice. Pure functions, safe in the browser.
 */
import { PRICE_WINDOW_DAYS } from './types/config.js';
import type { PriceWindow, PricingTier, TokenCost } from './types/config.js';

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const WEEK_MINUTES = 7 * 1440;
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

export interface PricingScheduleIssue {
  /** Body path of the offending field, e.g. "cost.pricingSchedule[1].to" */
  path: string;
  message: string;
  code: 'validation_failed' | 'pricing_window_tiers_required';
}

/** A tier counts only when it measures context tokens and its prices are finite numbers. */
export function isUsableTier(t: PricingTier): boolean {
  return t?.metric === 'context_tokens'
    && Number.isFinite(t.above)
    && Number.isFinite(t.inputPerMillion)
    && Number.isFinite(t.outputPerMillion)
    && (t.cachePerMillion === undefined || Number.isFinite(t.cachePerMillion));
}

/** "HH:MM" (or "24:00" when `end`) as minutes from midnight; null when malformed. */
function minutesOf(v: unknown, end: boolean): number | null {
  if (end && v === '24:00') return 1440;
  const m = typeof v === 'string' ? HHMM.exec(v) : null;
  if (!m) return null;
  const n = Number(m[1]) * 60 + Number(m[2]);
  return end && n === 0 ? null : n;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timezone: string): Intl.DateTimeFormat {
  let f = formatters.get(timezone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    formatters.set(timezone, f);
  }
  return f;
}

function isTimezone(v: unknown): v is string {
  if (typeof v !== 'string' || v === '') return false;
  try { formatter(v); return true; } catch { return false; }
}

/** The local wall clock of `t` in `timezone`, as a UTC timestamp truncated to the minute. */
function wall(t: number, timezone: string): number {
  const p: Record<string, number> = {};
  for (const part of formatter(timezone).formatToParts(new Date(t))) p[part.type] = Number(part.value);
  return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!);
}

function offsetAt(t: number, timezone: string): number {
  return wall(t, timezone) - (t - (((t % MINUTE) + MINUTE) % MINUTE));
}

/** Minutes of the week (Mon 00:00 = 0) covered by a valid window, as [start, length] per start day. */
function spans(w: PriceWindow): Array<[number, number]> {
  const from = minutesOf(w.from, false)!;
  const to = minutesOf(w.to, true)!;
  const length = to > from ? to - from : 1440 - from + to;
  const days = w.days ?? PRICE_WINDOW_DAYS;
  return days.map((d) => [PRICE_WINDOW_DAYS.indexOf(d) * 1440 + from, length]);
}

function covers(w: PriceWindow, weekMinute: number): boolean {
  return spans(w).some(([start, length]) => (weekMinute - start + WEEK_MINUTES) % WEEK_MINUTES < length);
}

const finiteNonNegative = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

function windowName(w: unknown, i: number): string {
  const label = (w as PriceWindow | null)?.label;
  return `Price window ${i + 1}${typeof label === 'string' && label.trim() ? ` ("${label}")` : ''}`;
}

/**
 * Every problem of `cost.pricingSchedule`, empty when it is absent or valid. Format errors are
 * `validation_failed`; a window without its own tiers on a model with tiers is `pricing_window_tiers_required`.
 */
export function validatePricingSchedule(cost: Partial<TokenCost> | null | undefined): PricingScheduleIssue[] {
  const schedule = (cost as { pricingSchedule?: unknown } | null | undefined)?.pricingSchedule;
  if (schedule === undefined || schedule === null) return [];
  const issues: PricingScheduleIssue[] = [];
  const bad = (path: string, message: string, code: PricingScheduleIssue['code'] = 'validation_failed') =>
    issues.push({ path: `cost.pricingSchedule${path}`, message, code });
  if (!Array.isArray(schedule)) { bad('', 'pricingSchedule must be an array of price windows'); return issues; }
  if (schedule.length === 0) return issues;
  if (!finiteNonNegative(cost?.inputPerMillion) || !finiteNonNegative(cost?.outputPerMillion)) {
    bad('', 'Price windows need the base inputPerMillion and outputPerMillion of the model');
  }
  const modelHasTiers = Array.isArray(cost?.pricingTiers) && cost.pricingTiers.length > 0;
  const valid: boolean[] = [];
  let timezone: string | undefined;
  schedule.forEach((w: unknown, i: number) => {
    const at = `[${i}]`;
    const name = windowName(w, i);
    const before = issues.length;
    if (typeof w !== 'object' || w === null || Array.isArray(w)) { bad(at, `${name} must be an object`); valid.push(false); return; }
    const pw = w as PriceWindow;
    if (pw.label !== undefined && typeof pw.label !== 'string') bad(`${at}.label`, `${name}: label must be a string`);
    if (pw.days !== undefined) {
      const days = pw.days as unknown;
      if (!Array.isArray(days) || days.length === 0 || new Set(days).size !== days.length
        || !days.every((d) => (PRICE_WINDOW_DAYS as readonly unknown[]).includes(d))) {
        bad(`${at}.days`, `${name}: days must be a non-empty list of distinct days (${PRICE_WINDOW_DAYS.join(', ')}); omit it for every day`);
      }
    }
    const from = minutesOf(pw.from, false);
    const to = minutesOf(pw.to, true);
    if (from === null) bad(`${at}.from`, `${name}: from must be a time between 00:00 and 23:59 (HH:MM)`);
    if (to === null) bad(`${at}.to`, `${name}: to must be a time between 00:01 and 24:00 (HH:MM); use 24:00 for midnight`);
    else if (from !== null && from === to) bad(`${at}.to`, `${name}: from and to must differ (use 00:00-24:00 for the whole day)`);
    if (!isTimezone(pw.timezone)) bad(`${at}.timezone`, `${name}: timezone must be an IANA timezone such as UTC or Asia/Shanghai`);
    else if (timezone === undefined) timezone = pw.timezone;
    else if (pw.timezone !== timezone) bad(`${at}.timezone`, `${name}: every price window of a model must use the same timezone (${timezone})`);
    for (const field of ['inputPerMillion', 'outputPerMillion'] as const) {
      if (!finiteNonNegative(pw[field])) bad(`${at}.${field}`, `${name}: ${field} must be a number >= 0`);
    }
    for (const field of ['cachePerMillion', 'cacheWritePerMillion'] as const) {
      if (pw[field] !== undefined && !finiteNonNegative(pw[field])) bad(`${at}.${field}`, `${name}: ${field} must be a number >= 0`);
    }
    const tiers = pw.pricingTiers as unknown;
    if (tiers !== undefined && !Array.isArray(tiers)) bad(`${at}.pricingTiers`, `${name}: pricingTiers must be an array`);
    else if (Array.isArray(tiers)) {
      const seen = new Set<number>();
      tiers.forEach((t: PricingTier, j: number) => {
        const ok = isUsableTier(t) && t.above > 0 && t.inputPerMillion >= 0 && t.outputPerMillion >= 0
          && (t.cachePerMillion === undefined || t.cachePerMillion >= 0) && !seen.has(t.above);
        if (!ok) bad(`${at}.pricingTiers[${j}]`, `${name}: tier ${j + 1} needs metric "context_tokens", a distinct above > 0 and prices >= 0`);
        else seen.add(t.above);
      });
    }
    if (modelHasTiers && (!Array.isArray(tiers) || tiers.length === 0)) {
      bad(`${at}.pricingTiers`, `${name} needs its own pricingTiers because the model has pricing tiers`, 'pricing_window_tiers_required');
    }
    valid.push(issues.length === before);
  });
  // Overlaps, checked on the minutes of the local week (all windows share one timezone).
  const owner = new Int16Array(WEEK_MINUTES).fill(-1);
  schedule.forEach((w: PriceWindow, i: number) => {
    if (!valid[i]) return;
    let overlapsWith = -1;
    for (const [start, length] of spans(w)) {
      for (let k = 0; k < length; k++) {
        const m = (start + k) % WEEK_MINUTES;
        if (owner[m]! >= 0 && owner[m] !== i) overlapsWith = owner[m]!;
        else owner[m] = i;
      }
    }
    if (overlapsWith >= 0) bad(`[${i}]`, `${windowName(w, i)} overlaps ${windowName(schedule[overlapsWith], overlapsWith)}`);
  });
  return issues;
}

const validity = new WeakMap<object, { schedule: unknown; ok: boolean }>();

/** The windows of a valid schedule; null when there is none or it is invalid (then the base price applies). */
export function usableSchedule(cost: Partial<TokenCost> | null | undefined): PriceWindow[] | null {
  const schedule = cost?.pricingSchedule;
  if (!cost || !Array.isArray(schedule) || schedule.length === 0) return null;
  let memo = validity.get(cost);
  if (!memo || memo.schedule !== schedule) {
    memo = { schedule, ok: validatePricingSchedule(cost).length === 0 };
    validity.set(cost, memo);
  }
  return memo.ok ? schedule : null;
}

/** The window active at `at` (start of the call), or null when the base price applies. */
export function activeWindow(cost: Partial<TokenCost> | null | undefined, at: Date): { window: PriceWindow; index: number } | null {
  const schedule = usableSchedule(cost);
  if (!schedule) return null;
  const local = new Date(wall(at.getTime(), schedule[0]!.timezone));
  const weekMinute = ((local.getUTCDay() + 6) % 7) * 1440 + local.getUTCHours() * 60 + local.getUTCMinutes();
  const index = schedule.findIndex((w) => covers(w, weekMinute));
  return index < 0 ? null : { window: schedule[index]!, index };
}

/** What the call is billed at: two instants with the same key cost the same. */
function priceKey(cost: Partial<TokenCost>, at: number): string {
  const p = activeWindow(cost, new Date(at))?.window ?? cost;
  return JSON.stringify([p.inputPerMillion, p.outputPerMillion, p.cachePerMillion ?? p.inputPerMillion,
    p.cacheWritePerMillion ?? p.inputPerMillion, p.pricingTiers ?? []]);
}

/**
 * The first instant after `at` (within 8 days) at which the applied price changes, or null.
 * Candidates are the window boundaries of each local day and the timezone's offset changes;
 * a boundary that does not exist locally (skipped hour) is replaced by the offset change itself.
 */
export function nextPriceChange(cost: Partial<TokenCost> | null | undefined, at: Date): Date | null {
  const schedule = usableSchedule(cost);
  if (!schedule) return null;
  const tz = schedule[0]!.timezone;
  const t0 = at.getTime();
  const horizon = t0 + 8 * DAY;
  const boundaries = new Set<number>();
  for (const w of schedule) {
    boundaries.add(minutesOf(w.from, false)!);
    boundaries.add(minutesOf(w.to, true)! % 1440);
  }
  const offsets = new Set<number>();
  const candidates = new Set<number>();
  for (let j = -1; j <= 9; j++) offsets.add(offsetAt(t0 + j * DAY, tz));
  for (let j = 0; j < 8; j++) {
    const a = t0 + j * DAY;
    const b = a + DAY;
    const target = offsetAt(b, tz);
    if (offsetAt(a, tz) === target) continue;
    // First minute in (a, b] with the new offset: the transition instant.
    let lo = Math.floor(a / MINUTE);
    let hi = Math.floor(b / MINUTE);
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (offsetAt(mid * MINUTE, tz) === target) hi = mid; else lo = mid;
    }
    candidates.add(hi * MINUTE);
  }
  const firstDay = Math.floor(wall(t0, tz) / DAY) * DAY;
  for (let k = 0; k <= 8; k++) {
    for (const minute of boundaries) {
      const local = firstDay + k * DAY + minute * MINUTE;
      for (const off of offsets) {
        const t = local - off;
        if (wall(t, tz) === local) candidates.add(t);
      }
    }
  }
  const k0 = priceKey(cost!, t0);
  for (const t of [...candidates].filter((c) => c > t0 && c <= horizon).sort((x, y) => x - y)) {
    if (priceKey(cost!, t) !== k0) return new Date(t);
  }
  return null;
}

/** The name of a window in the usage record and the API: its label, or "[days ]from-to timezone". */
export function windowLabel(w: PriceWindow): string {
  if (typeof w.label === 'string' && w.label.trim()) return w.label;
  return `${w.days?.length ? `${w.days.join(',')} ` : ''}${w.from}-${w.to} ${w.timezone}`;
}

/** The cache read price of the active window or the base price; absent when it has none (the cost then uses the input price, as ratesFor does). */
const cacheOf = (p: { cachePerMillion?: number }) => (p.cachePerMillion === undefined ? {} : { cachePerMillion: p.cachePerMillion });

/** The price applied from `at` on (an instant returned by nextPriceChange), below the first tier. */
function nextPrice(cost: TokenCost, at: Date): Record<string, unknown> {
  const active = activeWindow(cost, at)?.window;
  return {
    at: at.toISOString(),
    inputPerMillion: (active ?? cost).inputPerMillion,
    outputPerMillion: (active ?? cost).outputPerMillion,
    ...cacheOf(active ?? cost),
    ...(active ? { window: windowLabel(active) } : {}),
  };
}

/** The price a call started at `now` pays, below the first tier: the active window's or the base price (ROUT-1041). */
export function currentPrice(cost: TokenCost | undefined, now: Date): Record<string, unknown> | undefined {
  if (!cost) return undefined;
  const active = activeWindow(cost, now)?.window;
  const next = nextPriceChange(cost, now);
  return {
    inputPerMillion: (active ?? cost).inputPerMillion,
    outputPerMillion: (active ?? cost).outputPerMillion,
    ...cacheOf(active ?? cost),
    ...(active ? { window: windowLabel(active) } : {}),
    ...(next ? { nextChangeAt: next.toISOString(), next: nextPrice(cost, next) } : {}),
  };
}
