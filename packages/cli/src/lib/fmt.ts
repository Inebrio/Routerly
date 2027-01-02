/** USD amount for CLI output; `-` when the value is missing (e.g. models without pricing).
 *  Without `digits` float noise is trimmed (0.30000000000000004 -> $0.3) keeping 6 decimals for per-1K prices.
 *  A positive value that would round to all zeros is shown as `<$0.000001` (threshold), never `$0.000000`. */
export function fmtUsd(n: number | null | undefined, digits?: number): string {
  if (n == null) return '-';
  const d = digits ?? 6;
  const s = n.toFixed(d);
  if (n > 0 && Number(s) === 0) return `<$${(10 ** -d).toFixed(d)}`;
  return `$${digits === undefined ? +s : s}`;
}

/** Size in bytes for CLI output: `0 B`, `512 B`, `12.4 KB`, `3.0 MB`, `1.2 GB` (1024 steps). */
export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(1)} ${units[i]}`;
}

/** API 422 message without its trailing "Send <field>: true to confirm." hint, which names the API field, not the CLI flag. */
export function withoutApiConfirmHint(message: string): string {
  return message.replace(/\s*Send \w+: true to confirm\.$/, '');
}

/** What the service sends to tell subscription calls apart (ROUT-1338); absent fields read as none. */
export interface SubscriptionFigures { subscriptionCalls?: number | undefined; subscriptionOnly?: boolean | undefined }

/** Figures of one record or event: it counts only when it is a successful call with `billing: 'subscription'`. */
export const recordSubscription = (r: { billing?: string; outcome?: string }): SubscriptionFigures =>
  r.billing === 'subscription' && (r.outcome === undefined || r.outcome === 'success')
    ? { subscriptionCalls: 1, subscriptionOnly: true } : {};

/**
 * A cost that may include subscription calls (ROUT-1147): the one place that words them, never `$0`.
 * Only subscription calls -> "Included in subscription" ("subscription" in a table cell, `short`);
 * mixed -> the amount plus "N calls included in subscription"; otherwise the amount as `render` writes it.
 * `subscriptionOnly` without calls counts as none (never true by vacuity).
 */
export function fmtSubscription(
  amount: number | null | undefined,
  f: SubscriptionFigures,
  o: { short?: boolean; render?: (n: number | null | undefined) => string } = {},
): string {
  const calls = f.subscriptionCalls ?? 0;
  const base = (o.render ?? ((n) => (n == null ? 'n/a' : fmtUsd(n, 6))))(amount);
  if (calls <= 0) return base;
  if (f.subscriptionOnly) return o.short ? 'subscription' : 'Included in subscription';
  return o.short ? `${base} + subscription` : `${base} + ${calls} ${calls === 1 ? 'call' : 'calls'} included in subscription`;
}

/**
 * The suffix of a cost that leaves out successful calls with no known price (RLY-775): ` (+N n/a)`.
 * Nothing when the amount is unknown (`n/a` already says it), when no count is sent (a service that predates
 * it), or when nothing is left out. N is `unknownCostCalls` as the service counts it.
 */
export function unknownCostSuffix(amount: number | null | undefined, calls: number | undefined): string {
  return amount != null && calls ? ` (+${calls} n/a)` : '';
}
