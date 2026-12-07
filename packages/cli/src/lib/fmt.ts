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
