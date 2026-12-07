import { SegmentedChoice, type SegmentedOption } from './SegmentedChoice';

export type TriState = boolean | undefined;

interface TriStateToggleProps {
  value: TriState;
  onChange: (value: TriState) => void;
  /** Accessible name of the group (the visible label of the row). */
  label: string;
  labels: { unset: string; yes: string; no: string };
  disabled?: boolean;
  /** Only Yes / No, with No stored as absent and shown neutral: for a flag where "not declared" and "no" mean the same (decision). */
  binary?: boolean;
}

type Key = 'unset' | 'yes' | 'no';
const VALUES: Record<Key, TriState> = { unset: undefined, yes: true, no: false };
const keyOf = (v: TriState): Key => (v === undefined ? 'unset' : v ? 'yes' : 'no');

/** Yes / No / Not declared in one segmented control. */
export function TriStateToggle({ value, onChange, label, labels, disabled, binary }: TriStateToggleProps) {
  const options: SegmentedOption<Key>[] = binary
    ? [{ key: 'yes', label: labels.yes }, { key: 'unset', label: labels.no, tone: 'is-unset' }]
    : [{ key: 'unset', label: labels.unset, tone: 'is-unset' }, { key: 'yes', label: labels.yes }, { key: 'no', label: labels.no, tone: 'is-no' }];
  return (
    <SegmentedChoice
      options={options}
      value={keyOf(value)}
      onChange={k => onChange(VALUES[k])}
      label={label}
      disabled={disabled}
      className={binary ? 'segmented-binary' : undefined}
    />
  );
}
