import type { SpendGroupSeries } from '@routerly/shared';
import type { ChartPoint } from '../components/charts';

const BUCKET_MS = { hour: 3_600_000, day: 86_400_000 };

/**
 * Chart points of a spend group trend (ROUT-1395). The x axis is categorical, so a projection to the reset needs its
 * own points at the series step, or the whole rest of the window would be squeezed into one step.
 */
export function trendChartData(series: SpendGroupSeries, window: { since: string; until: string }): ChartPoint[] {
  const { points, projection, limitValue, bucket } = series;
  const limit = limitValue === null ? {} : { limit: limitValue };
  const last = points[points.length - 1];
  if (!last) return [];
  const data: ChartPoint[] = points.map(p => ({ label: p.at, used: p.value, ...limit, ...(projection ? { projected: null } : {}) }));
  if (!projection) return data;
  data[data.length - 1]!.projected = last.value;
  const from = Date.parse(last.at);
  const end = Date.parse(window.until);
  // The last interval ends "now" and may be shorter: the first one has the real step of a thinned series.
  const step = points.length > 1 ? Date.parse(points[1]!.at) - Date.parse(points[0]!.at) : BUCKET_MS[bucket];
  const times: number[] = [];
  for (let t = from + step; t < end; t += step) times.push(t);
  if (end > from) times.push(end);
  for (const t of times) {
    data.push({ label: new Date(t).toISOString(), used: null, ...limit, projected: +(last.value + (projection.value - last.value) * ((t - from) / (end - from))).toFixed(6) });
  }
  return data;
}
