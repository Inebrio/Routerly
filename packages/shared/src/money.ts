/**
 * Budget amount in dollars, the one formatter for spend limits and their consumption (dashboard and CLI).
 * Zero is "$0.00", never a blank; a tiny real spend is never shown as zero: below one cent three
 * significant digits ("$0.000046"), below a millionth "<$0.000001"; from one cent up, two to four decimals.
 */
export function formatBudgetUsd(usd: number): string {
  const sign = usd < 0 ? '-' : '';
  const abs = Math.abs(usd);
  if (abs === 0) return '$0.00';
  if (abs < 0.000001) return `${sign}<$0.000001`;
  if (abs < 0.01) return `${sign}$${Number(abs.toPrecision(3))}`;
  return `${sign}$${abs.toFixed(4).replace(/(\.\d\d)0+$/, '$1')}`;
}
