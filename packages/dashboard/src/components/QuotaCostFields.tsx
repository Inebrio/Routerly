import { useTranslation } from 'react-i18next';
import type { QuotaCost } from '@routerly/shared';
import { AdvancedSettings } from './AdvancedSettings';
import { FormField } from './FormField';

export interface QuotaCostDraft { input: string; output: string }

export const quotaCostDraft = (cost?: QuotaCost): QuotaCostDraft =>
  cost ? { input: String(cost.inputPerMillion), output: String(cost.outputPerMillion) } : { input: '', output: '' };

type Problem = 'both' | 'number';

/** What a save sends: both prices, or null when both fields are empty (0 stays 0). Anything else is a problem per field. */
export function readQuotaCost(draft: QuotaCostDraft): { cost: QuotaCost | null; problems: Partial<Record<keyof QuotaCostDraft, Problem>> } {
  const parse = (raw: string): number | undefined | null => {
    const text = raw.trim().replace(',', '.');
    if (text === '') return undefined;
    const n = Number(text);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const input = parse(draft.input);
  const output = parse(draft.output);
  const problem = (own: number | undefined | null, other: number | undefined | null): Problem | undefined =>
    own === null ? 'number' : own === undefined && other !== undefined ? 'both' : undefined;
  const inputProblem = problem(input, output);
  const outputProblem = problem(output, input);
  return {
    cost: typeof input === 'number' && typeof output === 'number' ? { inputPerMillion: input, outputPerMillion: output } : null,
    problems: { ...(inputProblem ? { input: inputProblem } : {}), ...(outputProblem ? { output: outputProblem } : {}) },
  };
}

const FIELDS = [['input', 'quotaCost.inputPerMillion'], ['output', 'quotaCost.outputPerMillion']] as const;

/**
 * Equivalent price of a quota connection, read by the Cheapest and Decision policies (ROUT-1061, ROUT-1049). A secondary
 * parameter, so it lives under "Advanced settings"; it opens by itself when it holds a stored value, an
 * error, or the form is read-only (the disabled fieldset would not let the operator open it).
 */
export function QuotaCostFields({ value, onChange, stored, attempt, serverErrors, readOnly }: {
  value: QuotaCostDraft;
  onChange: (next: QuotaCostDraft, path: string) => void;
  /** The connection already has a saved value. */
  stored: boolean;
  /** Saves refused because of these fields: above 0 every problem shows and the section opens again. */
  attempt: number;
  serverErrors: Record<string, string>;
  readOnly: boolean;
}) {
  const { t } = useTranslation();
  const { problems } = readQuotaCost(value);
  const errorOf = (field: keyof QuotaCostDraft, path: string) => {
    const problem = problems[field];
    // "Enter both" waits for a save: it would show up while the first price is still being typed.
    return problem && (problem === 'number' || attempt > 0) ? t(`connections.form.quotaCost.errors.${problem}`) : serverErrors[path];
  };
  const needsAttention = readOnly || stored || attempt > 0 || FIELDS.some(([, path]) => serverErrors[path]) || Boolean(serverErrors['quotaCost']);
  return (
    <AdvancedSettings key={attempt} testId="advanced-settings-quota-cost" forceOpen={needsAttention}>
      <span className="form-label">{t('connections.form.quotaCost.title')}</span>
      <p className="form-hint" style={{ marginTop: 0, marginBottom: 12 }}>{t('connections.form.quotaCost.hint')}</p>
      <div className="form-row">
        {FIELDS.map(([field, path]) => (
          <FormField key={field} label={t(`connections.form.quotaCost.${field}`)} error={errorOf(field, path)}>
            <input className="form-input" type="text" inputMode="decimal" disabled={readOnly}
              placeholder={t('connections.form.quotaCost.placeholder')}
              value={value[field]} onChange={e => onChange({ ...value, [field]: e.target.value }, path)} />
          </FormField>
        ))}
      </div>
      {serverErrors['quotaCost'] && <p className="form-error" role="alert">{serverErrors['quotaCost']}</p>}
    </AdvancedSettings>
  );
}
