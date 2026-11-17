/**
 * Cost of a single call. A call costs a fraction of a cent, so three significant
 * digits keep the number readable and non-zero down to a millionth of a dollar.
 * Unknown (null/undefined) reads "—": a zero would claim the call was free.
 */
export function fmtCallCost(n: number | null | undefined): string {
  if (n == null) return '—';
  if (n === 0) return '$0';
  if (n < 0.000001) return '<$0.000001';
  return `$${Number(n.toPrecision(3))}`;
}
