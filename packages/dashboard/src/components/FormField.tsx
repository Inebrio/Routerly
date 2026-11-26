import { cloneElement, isValidElement, useId } from 'react';
import type { ReactElement, ReactNode } from 'react';

/**
 * Label + control + hint + error with the right aria wiring (ROUT-873). The control is one child
 * element (input, select, SearchableSelect...) that receives id, aria-describedby and aria-invalid.
 */
export function FormField({ label, hint, error, children, suffix }: {
  label: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  children: ReactNode;
  /** Unit shown after the control (e.g. "s", "$"). */
  suffix?: ReactNode;
}) {
  const id = useId();
  const describedBy = [hint ? `${id}-hint` : '', error ? `${id}-error` : ''].filter(Boolean).join(' ') || undefined;
  const control = isValidElement(children)
    ? cloneElement(children as ReactElement<Record<string, unknown>>, { id, 'aria-describedby': describedBy, 'aria-invalid': error ? true : undefined })
    : children;
  return (
    <div className="form-group">
      <label className="form-label" htmlFor={id}>{label}</label>
      {suffix ? <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>{control}<span className="form-hint" style={{ margin: 0 }}>{suffix}</span></div> : control}
      {hint && <p className="form-hint" id={`${id}-hint`}>{hint}</p>}
      {error && <p className="form-error" id={`${id}-error`} role="alert" style={{ marginTop: 8, marginBottom: 0 }}>{error}</p>}
    </div>
  );
}
