import { describe, it, expect } from 'vitest';
import { profileLabel, kindLabel } from './profiles';

const t = ((k: string, o?: { defaultValue?: string }) =>
  ({ 'profiles.builtinLabels.fast': 'Veloce', 'profiles.list.custom': 'Personalizzato', 'routers.layout.tabs.security': 'Sicurezza' } as Record<string, string>)[k] ?? o?.defaultValue ?? k) as never;

describe('profileLabel', () => {
  it('translates a built-in preset by id', () => expect(profileLabel(t, { id: 'fast', label: 'Fast', builtin: true })).toBe('Veloce'));
  it('falls back to the service label for a preset without translation', () => expect(profileLabel(t, { id: 'new-preset', label: 'Turbo', builtin: true })).toBe('Turbo'));
  it('keeps a user profile named like a preset untouched', () => expect(profileLabel(t, { id: 'u-1', label: 'Fast', builtin: false })).toBe('Fast'));
  it('translates the synthetic custom profile', () => expect(profileLabel(t, { id: 'custom', label: 'Custom', builtin: false })).toBe('Personalizzato'));
});

describe('kindLabel', () => {
  it('reuses the router tab names', () => expect(kindLabel(t, 'security')).toBe('Sicurezza'));
});
