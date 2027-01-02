import { useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { ArrowLeft } from 'lucide-react';
import { cloneName } from '@routerly/shared';
import type { ApiError } from '../api';
import { useFieldErrors } from '../hooks/useFieldErrors';
import { useUnsavedChanges, UnsavedChangesModal } from '../hooks/useUnsavedChanges';
import { FormField } from './FormField';
import { TokenReveal } from './TokenReveal';

/**
 * Page that copies something under a new name (routers; experiments reuse it). It knows nothing about what is
 * copied: the caller passes the sentence that says what is and is not copied, the call that makes the copy and
 * where the copy opens. A token returned by the copy is shown once before opening it.
 */
export function ClonePage({ sourceName, takenNames, backPath, backTitle, notice, openLabel, missingPermission, fatal, sourceGoneCode, onClone, openPath }: {
  sourceName: string;
  /** Names of the same scope already in use (see sameNameScope). The service stays the judge for the ones not visible here. */
  takenNames: string[];
  backPath: string;
  backTitle: string;
  /** What is copied and what is not. */
  notice?: ReactNode;
  /** Label of the button that opens the copy after its token is shown. */
  openLabel: string;
  /** Permission the user lacks to make this copy: Clone is disabled and the permission is named. */
  missingPermission?: string | undefined;
  /** The source cannot be copied (not found, list not loaded): the message replaces the form. */
  fatal?: string;
  /** Error code saying the source no longer exists. Any other refusal keeps the form and shows its own sentence. */
  sourceGoneCode: string;
  onClone: (name: string) => Promise<{ id: string; token?: string }>;
  openPath: (id: string) => string;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const fieldErrors = useFieldErrors();
  // `{{label}}` is kept literal here: cloneName fills it with the name and counts up when it is taken.
  const suggested = cloneName(sourceName, takenNames, t('profiles.form.copySuffix', { label: '{{label}}' }));
  const [name, setName] = useState(suggested);
  const [err, setErr] = useState('');
  const [gone, setGone] = useState('');
  const [saving, setSaving] = useState(false);
  const [finished, setFinished] = useState(false);
  const [revealed, setRevealed] = useState<{ id: string; token: string } | null>(null);
  const busy = useRef(false);

  // No guard while the token shows: the copy exists and a new token comes from its Token tab.
  const { isBlocked, proceed, reset } = useUnsavedChanges(name !== suggested && !finished && !revealed);
  const problem = fatal || gone;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy.current || missingPermission || !name.trim()) return;
    busy.current = true;
    setSaving(true);
    setErr('');
    fieldErrors.reset();
    try {
      const copy = await onClone(name);
      // Flushed before navigating: the blocker reads the dirty flag from a ref updated by an effect.
      flushSync(() => setFinished(true));
      if (copy.token) setRevealed({ id: copy.id, token: copy.token });
      else navigate(openPath(copy.id));
    } catch (error) {
      const e2 = error as ApiError;
      if (e2.code === sourceGoneCode) setGone(t('clone.sourceGone'));
      else if (e2.code === 'router_not_assigned') setGone(e2.message);
      else if (!fieldErrors.fromError(e2).includes('name')) setErr(e2.message || t('routers.general.errors.saveFailed'));
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }

  return (
    <>
      <div className="page-header">
        <button type="button" className="btn-icon" style={{ marginBottom: 16, display: 'inline-flex', alignItems: 'center', gap: 6, padding: 4, width: 'fit-content' }} onClick={() => navigate(backPath)}>
          <ArrowLeft size={16} />
          <span style={{ fontSize: '0.8rem', fontWeight: 500 }}>{backTitle}</span>
        </button>
        <h1 style={{ overflowWrap: 'anywhere' }}>{sourceName ? t('clone.title', { name: sourceName }) : t('clone.submit')}</h1>
      </div>
      <div className="page-body">
        {revealed ? (
          <TokenReveal token={revealed.token} openLabel={openLabel} onOpen={() => navigate(openPath(revealed.id))} />
        ) : problem ? (
          <div style={{ maxWidth: 480 }}>
            <div className="form-error" role="alert">{problem}</div>
            <button type="button" className="btn btn-secondary" style={{ marginTop: 16 }} onClick={() => navigate(backPath)}>{backTitle}</button>
          </div>
        ) : (
          <form onSubmit={submit} style={{ maxWidth: 480 }}>
            {err && <div className="form-error" role="alert" style={{ marginBottom: 16 }}>{err}</div>}
            <FormField label={t('clone.nameLabel')} error={fieldErrors.errors.name}>
              <input className="form-input" value={name} onChange={e => { setName(e.target.value); fieldErrors.clear('name'); }} required />
            </FormField>
            {notice && <div className="notice-info" role="status" style={{ marginBottom: 16 }}>{notice}</div>}
            {missingPermission && <div className="notice-warning" role="status" style={{ marginBottom: 16 }}>{t('clone.permissionMissing', { permission: missingPermission })}</div>}
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <button type="button" className="btn btn-secondary" onClick={() => navigate(backPath)}>{t('clone.cancel')}</button>
              <button type="submit" className="btn btn-primary" disabled={saving || !!missingPermission || !name.trim()}>{t('clone.submit')}</button>
            </div>
          </form>
        )}
      </div>
      {isBlocked && <UnsavedChangesModal onConfirm={proceed} onCancel={reset} />}
    </>
  );
}
