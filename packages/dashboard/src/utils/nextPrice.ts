import type { CurrentPrice } from '../api';

/** "today 16:30", "tomorrow 16:30" or "Sat 16:30": the operator's local day and time, in the dashboard language (ROUT-1328). */
export function whenText(at: Date, now: Date, lang: string): string {
  const day = (d: Date) => Math.floor(new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() / 86_400_000);
  const diff = day(at) - day(now);
  const time = new Intl.DateTimeFormat(lang, { hour: '2-digit', minute: '2-digit' }).format(at);
  if (diff === 0 || diff === 1) return `${new Intl.RelativeTimeFormat(lang, { numeric: 'auto' }).format(diff, 'day')} ${time}`;
  return new Intl.DateTimeFormat(lang, { weekday: 'short', hour: '2-digit', minute: '2-digit' }).format(at);
}

/** The next price change of a model still ahead of `now`; null when none or already due (the next poll brings the new one). */
export function nextChange(cp: CurrentPrice | undefined, now: Date): { input: number; output: number; at: Date } | null {
  if (!cp?.next) return null;
  const at = new Date(cp.next.at);
  if (Number.isNaN(at.getTime()) || at.getTime() <= now.getTime()) return null;
  return { input: cp.next.inputPerMillion, output: cp.next.outputPerMillion, at };
}
