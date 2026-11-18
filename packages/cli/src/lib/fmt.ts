/** USD amount for CLI output; `-` when the value is missing (e.g. models without pricing).
 *  A positive value that would round to all zeros is shown as `<$0.000001` (threshold), never `$0.000000`. */
export function fmtUsd(n: number | null | undefined, digits?: number): string {
  if (n == null) return '-';
  if (digits === undefined) return `$${n}`;
  const s = n.toFixed(digits);
  if (n > 0 && Number(s) === 0) return `<$${(10 ** -digits).toFixed(digits)}`;
  return `$${s}`;
}
