import { useEffect, useState } from 'react';

/** Tracks a CSS media query (e.g. phone width) for props that CSS cannot reach, such as chart axis widths. */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mql = window.matchMedia(query);
    const on = () => setMatches(mql.matches);
    on();
    if (!mql.addEventListener) return;
    mql.addEventListener('change', on);
    return () => mql.removeEventListener('change', on);
  }, [query]);
  return matches;
}
