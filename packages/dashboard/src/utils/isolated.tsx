import type { TFunction } from 'i18next';

const MARK = '⁣';
/**
 * A translated sentence with each value in its own <bdi>, so times, numbers and ids keep their order in RTL text.
 * Values named in `ltr` (model ids, raw keys) are forced left-to-right; the others take their own direction.
 */
export function isolated(t: TFunction, key: string, values: Record<string, string>, ltr: string[] = []) {
  const marked = Object.fromEntries(Object.keys(values).map(k => [k, `${MARK}${k}${MARK}`]));
  return t(key, marked).split(new RegExp(`${MARK}(\\w+)${MARK}`)).map((part, i) =>
    i % 2 ? <bdi key={i} dir={ltr.includes(part) ? 'ltr' : undefined}>{values[part]}</bdi> : part);
}
