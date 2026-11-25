import { useEffect, type RefObject } from 'react';

/**
 * Scroll behaviour shared by the tab rows (`SectionTabs`, `SubTabs`). The system
 * scrollbar is hidden, so the row must still be reachable without it:
 * - `data-more-start` / `data-more-end` mark the sides that hide other tabs (CSS fades them);
 *   they are recomputed when the row scrolls, when the row resizes and when its content
 *   changes size without the row resizing (tabs added, labels translated, web fonts loaded);
 * - the vertical wheel over the row scrolls it sideways until its edge, then the page scrolls;
 * - the active tab is brought into view when `activeKey` changes.
 * Positions are logical (start = 0) so the same code works in LTR and RTL.
 */
export function useTabRowScroll(ref: RefObject<HTMLElement | null>, activeKey: string) {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const rtl = () => getComputedStyle(el).direction === 'rtl';
    const update = () => {
      const off = Math.abs(el.scrollLeft);
      el.toggleAttribute('data-more-start', off > 1);
      el.toggleAttribute('data-more-end', off + el.clientWidth < el.scrollWidth - 1);
    };
    const onWheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      const max = el.scrollWidth - el.clientWidth;
      if (max <= 1) return;
      const off = Math.abs(el.scrollLeft);
      const d = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      if ((d > 0 && off >= max - 1) || (d < 0 && off <= 0)) return;
      e.preventDefault();
      el.scrollLeft += rtl() ? -d : d;
    };
    el.addEventListener('scroll', update, { passive: true });
    el.addEventListener('wheel', onWheel, { passive: false });
    // The row keeps its width when the tabs grow, so observing the row alone misses the overflow:
    // observe each tab too, and the tab list for tabs added later.
    const ro = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(update);
    const observeAll = () => { ro?.observe(el); for (const c of Array.from(el.children)) ro?.observe(c); };
    observeAll();
    const mo = typeof MutationObserver === 'undefined' ? undefined
      : new MutationObserver(() => { observeAll(); update(); });
    mo?.observe(el, { childList: true, subtree: true, characterData: true });
    update();
    return () => {
      el.removeEventListener('scroll', update); el.removeEventListener('wheel', onWheel);
      ro?.disconnect(); mo?.disconnect();
    };
  }, [ref]);

  useEffect(() => {
    ref.current?.querySelector('.active')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [ref, activeKey]);
}
