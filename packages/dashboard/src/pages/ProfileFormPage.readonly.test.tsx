import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router-dom';

// A built-in profile is read-only with the real editors: nothing to act on, and nothing faded (RLY-641).
vi.mock('../api', () => ({
  getProfiles: vi.fn(async () => [
    { id: 'routing', kind: 'routing', version: 1, label: 'R', builtin: true, selector: 'argmax', fallbackStrategy: 'next-best',
      policies: [{ type: 'health', enabled: true }, { type: 'llm', enabled: true, config: { routingModelId: 'm' } }] },
    { id: 'optimizer', kind: 'optimizer', version: 1, label: 'O', builtin: true,
      optimizers: { steps: [{ id: 'ccr', enabled: true, threshold: 4 }] } },
    { id: 'security', kind: 'security', version: 1, label: 'S', builtin: true,
      guardrails: { rules: [{ type: 'regex', target: 'request', config: { patterns: ['x'] } }] }, pii: { policies: [] } },
  ]),
  createProfile: vi.fn(),
  updateProfile: vi.fn(),
  getModels: vi.fn(async () => []),
  getInstalledOptimizers: vi.fn(async () => [{ id: 'ccr', klass: 'recoverable', installed: true }]),
}));
vi.mock('../AuthContext', () => ({ useAuth: () => ({ can: () => true }) }));

import { ProfileFormPage } from './ProfileFormPage';

afterEach(cleanup);

describe.each(['routing', 'optimizer', 'security'])('built-in %s profile', id => {
  it('has no control that mouse or keyboard can act on, and no faded block', async () => {
    const { container } = render(
      <MemoryRouter initialEntries={[`/dashboard/routers/profiles/${id}`]}>
        <Routes><Route path="/dashboard/routers/profiles/:id" element={<ProfileFormPage />} /></Routes>
      </MemoryRouter>
    );
    await waitFor(() => expect(screen.getByLabelText('Label')).toBeDisabled());
    const lock = container.querySelector('fieldset.form-lock') as HTMLFieldSetElement;
    await waitFor(() => expect(lock.querySelectorAll('input, button, [role="combobox"]').length).toBeGreaterThan(0));
    expect(lock.disabled).toBe(true);
    // jsdom does not propagate :disabled from a fieldset, user-event does: act and nothing changes, tab never lands inside.
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const state = () => [...lock.querySelectorAll('input')].map(i => `${i.checked}:${i.value}`).join() + lock.textContent;
    const before = state();
    for (const el of lock.querySelectorAll('input, button, [role="combobox"]')) await user.click(el);
    expect(state()).toBe(before);
    expect(screen.queryByRole('listbox')).toBeNull();
    (document.activeElement as HTMLElement).blur();
    for (let i = 0; i < 60; i++) {
      await user.tab();
      expect(lock.contains(document.activeElement), document.activeElement?.outerHTML).toBe(false);
    }
    // Custom controls are not disabled by a fieldset: they read the read-only context themselves.
    for (const el of lock.querySelectorAll('[role="combobox"], div[role="button"]')) {
      expect(el.getAttribute('aria-disabled'), el.outerHTML).toBe('true');
      expect(el.getAttribute('tabindex'), el.outerHTML).toBe('-1');
    }
    for (let el: HTMLElement | null = lock; el; el = el.parentElement) expect(el.style.opacity).toBe('');
  });
});
