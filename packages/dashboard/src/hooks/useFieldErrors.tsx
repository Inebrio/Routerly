import { useState } from 'react';
import type { ApiError } from '../api';

/** Server `fields[]` shown under their control. One way for every form that follows the error contract. */
export function useFieldErrors() {
  const [errors, setErrors] = useState<Record<string, string>>({});
  return {
    errors,
    reset: () => setErrors({}),
    /** Stores the fields of an error; returns their paths. */
    fromError(e: unknown): string[] {
      const fields = (e as ApiError).fields ?? [];
      setErrors(Object.fromEntries(fields.map(f => [f.path, f.message])));
      return fields.map(f => f.path);
    },
    /** Editing a field clears the server message attached to it (and to its sub-fields). */
    clear: (path: string) => setErrors(prev => Object.fromEntries(Object.entries(prev).filter(([p]) => p !== path && !p.startsWith(`${path}.`)))),
    /** aria wiring for a field the service rejected. */
    invalid: (path: string) => errors[path] ? { 'aria-invalid': true as const, 'aria-describedby': `err-${path}` } : {},
    fieldError: (path: string) => errors[path]
      ? <div id={`err-${path}`} className="form-error" style={{ marginTop: 4 }}>{errors[path]}</div>
      : null,
  };
}
