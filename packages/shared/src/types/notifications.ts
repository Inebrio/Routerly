/**
 * Human-readable catalog for the notification events (T51).
 *
 * The wire keeps the slug (`provider.rate_limited`): it is stable, greppable
 * and what channel filters match on. This module turns that slug into what a
 * person reads, and is shared by dashboard and CLI so both say the same thing.
 * Pure data and pure functions, safe in the browser.
 */
import type { NotificationEvent } from './config.js';

/** Broad area an event belongs to. Drives the category filter in the UI. */
export type NotificationCategory =
  | 'routing'
  | 'provider'
  | 'budget'
  | 'config'
  | 'security'
  | 'system';

export const NOTIFICATION_CATEGORIES = [
  'routing', 'provider', 'budget', 'config', 'security', 'system',
] as const;

export interface NotificationEventMeta {
  category: NotificationCategory;
  /** Short sentence describing what happened, no punctuation at the end. */
  title: string;
}

export const NOTIFICATION_EVENT_CATALOG: Record<NotificationEvent, NotificationEventMeta> = {
  'provider.error':           { category: 'provider', title: 'Provider call failed' },
  'provider.degraded':        { category: 'provider', title: 'Provider degraded' },
  'provider.recovered':       { category: 'provider', title: 'Provider recovered' },
  'provider.rate_limited':    { category: 'provider', title: 'Provider rate limited' },
  'routing.no_candidates':    { category: 'routing',  title: 'No model could serve the request' },
  'routing.fallback_used':    { category: 'routing',  title: 'Fallback model used' },
  'auth.login_failed':        { category: 'security', title: 'Failed sign-in' },
  'auth.token_invalid':       { category: 'security', title: 'Invalid API token' },
  'config.model_added':       { category: 'config',   title: 'Model added' },
  'config.model_deleted':     { category: 'config',   title: 'Model deleted' },
  'config.model_unavailable': { category: 'config',   title: 'Model no longer available in the catalog' },
  'config.model_restored':    { category: 'config',   title: 'Model available again' },
  'config.router_created':   { category: 'config',   title: 'Router created' },
  'config.router_deleted':   { category: 'config',   title: 'Router deleted' },
  'budget.threshold_reached': { category: 'budget',   title: 'Budget threshold reached' },
  'budget.exceeded':          { category: 'budget',   title: 'Budget exhausted' },
  'budget.reset':             { category: 'budget',   title: 'Budget period reset' },
  // Neutral: a model limit and a connection's subscription window (ROUT-1294) raise the same three events.
  'budget.quota_threshold_reached': { category: 'budget', title: 'Quota near its limit' },
  'budget.quota_exhausted':   { category: 'budget',   title: 'Quota exhausted' },
  'budget.quota_reset':       { category: 'budget',   title: 'Quota reset' },
  'budget.quota_consumption_high': { category: 'budget', title: 'Quota consumption high' },
  'budget.quota_rate_exceeded': { category: 'budget', title: 'Quota tokens in the last 60 minutes over the alert threshold' },
  'budget.cache_writes_exceeded': { category: 'budget', title: 'Cache writes per message over the alert threshold' },
  'system.startup':           { category: 'system',   title: 'Service started' },
  'system.shutdown':          { category: 'system',   title: 'Service stopped' },
  'system.update_available':  { category: 'system',   title: 'A newer release is available' },
  'system.permissions_unsafe': { category: 'system',   title: 'Unsafe file permissions' },
};

/** Prefix to category, so an event added later still lands in the right group. */
const PREFIX_CATEGORY: Record<string, NotificationCategory> = {
  provider: 'provider',
  routing: 'routing',
  budget: 'budget',
  config: 'config',
  auth: 'security',
  system: 'system',
};

function meta(event: string): NotificationEventMeta | undefined {
  return NOTIFICATION_EVENT_CATALOG[event as NotificationEvent];
}

function text(value: unknown): string {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : '';
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Title for an event. Events outside the catalog fall back to their slug with
 * separators turned into spaces, so a new event is still readable before it
 * gets an entry here.
 */
export function notificationTitle(event: string): string {
  const known = meta(event);
  if (known) return known.title;
  const words = event.replace(/[._-]+/g, ' ').trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : event;
}

/** Category of an event, resolved by catalog first, then by prefix. */
export function notificationCategory(event: string): NotificationCategory {
  return meta(event)?.category ?? PREFIX_CATEGORY[event.split('.')[0] ?? ''] ?? 'system';
}

/**
 * A subscription window key in words: `unified-5h` -> 5-hour session, `unified-7d_opus` -> 7-day window of
 * the opus family. Also the representative claim an overall rejection is named after (`five_hour`, `seven_day_opus`).
 */
function windowWords(window: string): string {
  if (window === 'unified') return 'subscription';
  const claim = /^(five_hour|seven_day)(?:_(.+))?$/.exec(window);
  const m = claim ? [window, claim[1] === 'five_hour' ? '5' : '7', claim[1] === 'five_hour' ? 'h' : 'd', claim[2]] : /^unified-(\d+)([hd])(?:_(.+))?$/.exec(window);
  if (!m) return window ? `${window} window` : '';
  const span = m[2] === 'h' ? `${m[1]}-hour session` : `${m[1]}-day window`;
  return m[3] ? `${span} of the ${m[3]} family` : span;
}

const CONNECTION_QUOTA_EVENTS = new Set(['budget.quota_threshold_reached', 'budget.quota_exhausted', 'budget.quota_reset']);

/** ISO instant as `2026-12-08 15:00 UTC`; empty when not a date. */
function utc(value: unknown): string {
  const t = Date.parse(text(value));
  return Number.isNaN(t) ? '' : `${new Date(t).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** Cause of a quota alert raised by a connection's subscription window (ROUT-1294): connection, window, percentage, threshold, reset. */
function connectionQuotaCause(event: string, details: Record<string, unknown>): string {
  const parts = [text(details['connectionLabel']) || text(details['connectionId']), windowWords(text(details['window']))];
  const pct = num(details['pct']);
  const threshold = num(details['threshold']);
  const resetsAt = utc(details['resetsAt']);
  if (event === 'budget.quota_reset') {
    if (resetsAt) parts.push(`reset at ${resetsAt}`);
    if (pct !== undefined) parts.push(`now ${pct}% used`);
  } else {
    if (pct !== undefined) parts.push(threshold !== undefined ? `${pct}% used, threshold ${threshold}%` : `${pct}% used`);
    if (resetsAt) parts.push(`resets ${resetsAt}`);
  }
  return parts.filter(Boolean).join(' · ');
}

/**
 * One line explaining why the event fired, built from its details: what was
 * involved, then the provider's own error message when there is one. Empty
 * string when the details carry nothing worth showing.
 */
export function notificationCause(event: string, details: Record<string, unknown> = {}): string {
  if (CONNECTION_QUOTA_EVENTS.has(event) && text(details['connectionId'])) return connectionQuotaCause(event, details);
  const parts: string[] = [];
  const model = text(details['modelId']);
  const provider = text(details['provider']);
  if (model) parts.push(provider ? `${model} on ${provider}` : model);
  else if (provider) parts.push(provider);

  switch (event) {
    case 'routing.no_candidates': {
      const requested = text(details['requestedModel']);
      parts.push(requested ? `requested ${requested}` : 'no candidate left after filtering');
      break;
    }
    case 'routing.fallback_used': {
      const primary = text(details['primaryModelId']);
      const fallback = text(details['fallbackModelId']);
      if (primary && fallback) parts.push(`${primary} replaced by ${fallback}`);
      if (details['quotaFallback'] === true) parts.push('quota model');
      break;
    }
    case 'provider.degraded': {
      const errors = num(details['consecutiveErrors']);
      if (errors !== undefined) parts.push(`${errors} consecutive failures`);
      break;
    }
    case 'budget.threshold_reached': {
      const pct = num(details['pct']);
      const metric = text(details['metric']);
      const window = text(details['window']);
      if (pct !== undefined) parts.push(`${pct}% of the ${metric || 'budget'} limit${window ? ` per ${window}` : ''}`);
      break;
    }
    case 'budget.quota_consumption_high': {
      const tokens = num(details['tokens']);
      const threshold = num(details['tokensPerHour']);
      const hour = text(details['hour']);
      if (tokens !== undefined && threshold !== undefined) parts.push(`${tokens} tokens on quota models, threshold ${threshold} per hour`);
      if (hour) parts.push(`hour from ${hour.slice(0, 16).replace('T', ' ')} UTC`);
      break;
    }
    case 'budget.quota_rate_exceeded':
    case 'budget.cache_writes_exceeded': {
      const value = num(details['value']);
      const threshold = num(details['threshold']);
      const minutes = num(details['windowMinutes']);
      const what = event === 'budget.quota_rate_exceeded' ? 'quota tokens' : 'cache write tokens per message';
      if (value !== undefined && threshold !== undefined) parts.push(`${value} ${what}, threshold ${threshold}`);
      if (minutes !== undefined) parts.push(`last ${minutes} minutes`);
      const main = text(details['mainModelId']);
      if (main) parts.push(`mostly ${main}`);
      break;
    }
    case 'auth.login_failed': {
      const email = text(details['email']);
      if (email) parts.push(email);
      break;
    }
    case 'config.router_created':
    case 'config.router_deleted': {
      const name = text(details['name']);
      if (name) parts.push(name);
      break;
    }
    default:
      break;
  }

  const reason = text(details['reason']);
  if (reason) parts.push(reason.replace(/_/g, ' '));
  const error = text(details['error']);
  if (error) parts.push(error);

  return parts.join(' · ');
}
