import { describe, it, expect } from 'vitest';
import { nextChange, whenText } from './nextPrice';

const now = new Date(2026, 11, 11, 10, 0);
const cp = (at: Date) => ({ inputPerMillion: 1, outputPerMillion: 2, next: { at: at.toISOString(), inputPerMillion: 0.07, outputPerMillion: 0.14 } });

describe('next price (ROUT-1328)', () => {
  it('says today, tomorrow or the weekday in the language', () => {
    expect(whenText(new Date(2026, 11, 11, 16, 30), now, 'en')).toMatch(/^today 0?4:30/);
    expect(whenText(new Date(2026, 11, 12, 16, 30), now, 'en')).toMatch(/^tomorrow 0?4:30/);
    expect(whenText(new Date(2026, 11, 12, 16, 30), now, 'it')).toMatch(/^domani 16:30/);
    expect(whenText(new Date(2026, 11, 14, 16, 30), now, 'en')).toMatch(/^Mon/);
  });
  it('hides a change that is already due or missing', () => {
    expect(nextChange(cp(new Date(2026, 11, 11, 9, 0)), now)).toBeNull();
    expect(nextChange({ inputPerMillion: 1, outputPerMillion: 2 }, now)).toBeNull();
    expect(nextChange(undefined, now)).toBeNull();
    expect(nextChange(cp(new Date(2026, 11, 11, 16, 30)), now)).toMatchObject({ input: 0.07, output: 0.14 });
  });
});
