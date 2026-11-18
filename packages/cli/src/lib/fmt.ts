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
