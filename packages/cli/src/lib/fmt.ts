/** USD amount for CLI output; `-` when the value is missing (e.g. models without pricing). */
export function fmtUsd(n: number | null | undefined, digits?: number): string {
  if (n == null) return '-';
  // Default: trim float noise (0.30000000000000004 -> 0.3) but keep per-1K prices precise.
  return `$${digits === undefined ? +n.toFixed(6) : n.toFixed(digits)}`;
}
