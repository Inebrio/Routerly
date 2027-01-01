import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router-dom';

// A built-in profile is read-only with the real editors: nothing changes, everything stays readable and
// reachable (RLY-644), and nothing is faded around the controls (RLY-641).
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
  it('has no value that mouse or keyboard can change, no inert and no faded block', async () => {
    const { container } = render(
      <MemoryRouter initialEntries={[`/dashboard/routers/profiles/${id}`]}>
        <Routes><Route path="/dashboard/routers/profiles/:id" element={<ProfileFormPage />} /></Routes>
      </MemoryRouter>
    );
    await waitFor(() => expect(screen.getByLabelText('Label')).toBeDisabled());
    const lock = container.querySelector('fieldset') as HTMLFieldSetElement;
    await waitFor(() => expect(lock.querySelectorAll('input, button, [role="combobox"]').length).toBeGreaterThan(0));
    expect(lock.disabled).toBe(true);
    expect(container.querySelector('[inert]')).toBeNull();

    // jsdom does not propagate :disabled from a fieldset, user-event does: act and nothing changes.
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const state = () => [...lock.querySelectorAll('input')].map(i => `${i.checked}:${i.value}`).join() + lock.textContent;
    const before = state();
    for (const el of lock.querySelectorAll('input, button, [role="combobox"]')) await user.click(el);
    expect(state()).toBe(before);
    expect(screen.queryByRole('listbox')).toBeNull();

    // Custom selects read the read-only context: reachable by keyboard, announced as disabled, they do not open.
    for (const el of lock.querySelectorAll<HTMLElement>('[role="combobox"]')) {
      expect(el.getAttribute('aria-disabled'), el.outerHTML).toBe('true');
      expect(el.getAttribute('tabindex'), el.outerHTML).toBe('0');
      el.focus();
      await user.keyboard('{Enter}{ArrowDown} ');
    }
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(state()).toBe(before);

    for (let el: HTMLElement | null = lock; el; el = el.parentElement) expect(el.style.opacity).toBe('');
  });
});
