import { useId, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { useFilterState } from '../hooks/useFilterState';

interface CollapsibleGuideProps {
  /** localStorage key of the choice; include the user id so each user keeps their own. */
  storageKey: string;
  title: string;
  children: ReactNode;
}

/**
 * Guide card that folds to its title (ROUT-901). The title and the chevron stay visible and reopen the body;
 * the choice is remembered under storageKey. Open by default: a guide is read first, folded only on request.
 */
export function CollapsibleGuide({ storageKey, title, children }: CollapsibleGuideProps) {
  const id = useId();
  const [open, setOpen] = useFilterState<boolean>({
    key: storageKey,
    defaultValue: true,
    // Anything that is not a saved boolean counts as open.
    deserialize: v => { const parsed: unknown = JSON.parse(v); return typeof parsed === 'boolean' ? parsed : true; },
  });
  return (
    <section className="card" style={{ marginBottom: 20 }} aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`} style={{ fontSize: '1rem', margin: open ? '0 0 6px' : 0 }}>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={`${id}-body`}
          onClick={() => setOpen(v => !v)}
          style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, width: '100%', background: 'none', border: 'none', padding: 0, color: 'inherit', font: 'inherit', textAlign: 'left', cursor: 'pointer' }}
        >
          {title}
          <ChevronDown size={16} style={{ flexShrink: 0, transform: open ? 'rotate(180deg)' : 'rotate(0deg)', transition: 'transform 0.2s ease' }} />
        </button>
      </h2>
      <div id={`${id}-body`} hidden={!open}>{children}</div>
    </section>
  );
}
