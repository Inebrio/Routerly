import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { RouterCreateForm } from './RouterFormShared';

vi.mock('../../api', () => ({ createRouter: vi.fn() }));
vi.mock('../../AuthContext', () => ({ useAuth: () => ({ can: () => true }) }));
vi.mock('../../hooks/useUnsavedChanges', () => ({
  useUnsavedChanges: () => ({ isBlocked: false, proceed: vi.fn(), reset: vi.fn() }),
  UnsavedChangesModal: () => null,
}));

async function openAdvanced(kind: 'router' | 'passthrough') {
  render(
    <MemoryRouter>
      <RouterCreateForm kind={kind} buildExtraPayload={() => ({})} afterCreatePath={id => `/${id}`} submitLabel="Create" />
    </MemoryRouter>,
  );
  await userEvent.click(screen.getByRole('button', { name: /Advanced settings/i }));
}

describe('RouterCreateForm — TTFT timeout local-model note (ROUT-505)', () => {
  it('shows the note for a router with the default 2000 ms timeout', async () => {
    await openAdvanced('router');
    expect(screen.getByText(/Local models \(Ollama, custom\).*30000/)).toBeTruthy();
  });

  it('hides the note once the timeout is raised to 30000', async () => {
    await openAdvanced('router');
    const input = screen.getByDisplayValue('2000');
    await userEvent.clear(input);
    await userEvent.type(input, '30000');
    expect(screen.queryByText(/Local models/)).toBeNull();
  });

  it('does not show the note for a passthrough router (no own models)', async () => {
    await openAdvanced('passthrough');
    expect(screen.queryByText(/Local models/)).toBeNull();
  });
});
