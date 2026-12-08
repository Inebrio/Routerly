import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { RefreshCw } from 'lucide-react';

/** A write refused because the router changed after the page read it (409 revision_conflict, ROUT-1124). */
export function isRevisionConflict(e: unknown): boolean {
  const err = e as { status?: number; code?: string } | undefined;
  return err?.status === 409 && err.code === 'revision_conflict';
}

/**
 * In place of the form error after a revision conflict (ROUT-1254). No "overwrite anyway": it would bring back
 * the lost update. The form keeps what was typed (it can be copied) until the operator reloads.
 */
export function RevisionConflictNotice({ partial, reloading, onReload }: {
  /** A multi-step save where an earlier step went through. */
  partial?: boolean;
  reloading?: boolean;
  onReload: () => void;
}) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  // The notice sits at the top of the form and the save button at the bottom of long tabs: bring it into view
  // when it appears, so a refused save is never silent (DESIGN principle 7).
  useEffect(() => {
    ref.current?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  }, [partial]);
  return (
    <div ref={ref} className="notice-warning" role="status" data-testid="revision-conflict" style={{ flexDirection: 'column', marginBottom: 16 }}>
      <strong>{t(partial ? 'common.revisionConflict.partial' : 'common.revisionConflict.title')}</strong>
      <span>{t('common.revisionConflict.discard')}</span>
      <div>
        <button type="button" className="btn btn-secondary" onClick={onReload} disabled={reloading}>
          {reloading ? <span className="spinner" /> : <RefreshCw size={14} />} {t('common.revisionConflict.reload')}
        </button>
      </div>
    </div>
  );
}
