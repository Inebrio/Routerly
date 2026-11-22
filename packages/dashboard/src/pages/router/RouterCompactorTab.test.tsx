import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route, Outlet } from 'react-router-dom';
import { RouterCompactorTab } from './RouterCompactorTab';

vi.mock('../../api', () => ({ updateRouter: vi.fn(), getModels: vi.fn() }));
vi.mock('../../AuthContext', () => ({ useAuth: vi.fn() }));

// Plain <select> so onChange fires on selectOptions.
vi.mock('../../components/SearchableSelect', () => ({
  SearchableSelect: ({ options, value, onChange, ariaLabel, disabled }: {
    options: { value: string; label: string }[]; value: string; onChange: (v: string) => void; ariaLabel?: string; disabled?: boolean;
  }) => (
    <select aria-label={ariaLabel} value={value} onChange={e => onChange(e.target.value)} disabled={disabled}>
      <option value="">-</option>
      {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  ),
}));

import { updateRouter, getModels } from '../../api';
import { useAuth } from '../../AuthContext';

const mockUpdate = vi.mocked(updateRouter as (...a: unknown[]) => Promise<unknown>);
const mockGetModels = vi.mocked(getModels as () => Promise<unknown>);
const mockUseAuth = vi.mocked(useAuth);
const setRouter = vi.fn();

const base = { id: 'r1', name: 'Test', kind: 'router', models: [{ modelId: 'openai/gpt-4o' }] };
const withCompactor = {
  ...base,
  compactor: {
    contextCheck: true,
    mode: 'if-needed',
    targetPercent: 70,
    allowedClasses: ['lossless', 'recoverable'],
    policies: [
      { id: 'clear-tool-results', enabled: true, keep: 3 },
      { id: 'condense', enabled: true },
      { id: 'llm-summary', enabled: false },
    ],
  },
};

function setAuth(perms: string[]) {
  mockUseAuth.mockReturnValue({ can: (p: string) => perms.includes(p) } as unknown as ReturnType<typeof useAuth>);
}

function renderTab(router: Record<string, unknown>) {
  function Wrapper() { return <Outlet context={{ router, setRouter }} />; }
  return render(
    <MemoryRouter initialEntries={['/dashboard/routers/r1/compactor']}>
      <Routes>
        <Route path="/dashboard/routers/:id" element={<Wrapper />}>
          <Route path="compactor" element={<RouterCompactorTab />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  setAuth(['optimizers:read', 'optimizers:manage', 'router:write']);
  mockGetModels.mockResolvedValue([{ id: 'openai/gpt-4o-mini', name: 'mini', provider: 'openai', endpoint: '', cost: { inputPerMillion: 0, outputPerMillion: 0 }, contextWindow: 128000 }]);
  mockUpdate.mockResolvedValue({ ...withCompactor });
});
afterEach(() => vi.clearAllMocks());

describe('RouterCompactorTab', () => {
  it('shows a spinner then the stored config', async () => {
    renderTab(withCompactor);
    expect(document.querySelector('.spinner')).toBeTruthy();
    expect(await screen.findByDisplayValue('70')).toBeInTheDocument();
    expect(screen.getByText('Clear tool results')).toBeInTheDocument();
    expect(screen.getByDisplayValue('3')).toBeInTheDocument();
    expect(screen.getByLabelText('When to compact')).toHaveValue('if-needed');
  });

  it('edits and saves the full config through updateRouter', async () => {
    const user = userEvent.setup();
    renderTab(withCompactor);
    const target = await screen.findByDisplayValue('70');
    await user.clear(target);
    await user.type(target, '60');
    await user.click(screen.getByRole('switch', { name: /^Lossy/ }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    const [id, payload] = mockUpdate.mock.calls[0] as [string, { compactor: { targetPercent: number; allowedClasses: string[]; mode: string; policies: { id: string }[] } }];
    expect(id).toBe('r1');
    expect(payload.compactor.targetPercent).toBe(60);
    expect(payload.compactor.allowedClasses).toEqual(['lossless', 'recoverable', 'lossy']);
    expect(payload.compactor.mode).toBe('if-needed');
    expect(payload.compactor.policies.map(p => p.id).sort()).toEqual(['clear-tool-results', 'condense', 'llm-summary']);
    expect(setRouter).toHaveBeenCalled();
  });

  it('turning it off saves compactor: null', async () => {
    const user = userEvent.setup();
    renderTab(withCompactor);
    await user.click(await screen.findByRole('switch', { name: /Enable compactor/ }));
    expect(screen.getByText(/Off: requests are sent as they are/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    expect((mockUpdate.mock.calls[0] as [string, { compactor: unknown }])[1].compactor).toBeNull();
  });

  it('no router-level Enable/Turn off buttons: master is the shared Toggle, config sections grouped', async () => {
    renderTab(withCompactor);
    await screen.findByDisplayValue('70');
    expect(screen.queryByRole('button', { name: /Enable compactor|Turn off/ })).toBeNull();
    expect(screen.getByRole('switch', { name: /Enable compactor/ })).toBeChecked();
    for (const s of ['check', 'when', 'classes', 'policies']) expect(screen.getByTestId(`compactor-section-${s}`)).toBeInTheDocument();
    // defaults visible, policy descriptions and class badge in the row
    expect(screen.getByText(/Default 80/)).toBeInTheDocument();
    expect(screen.getByTestId('compactor-policy-condense')).toHaveTextContent(/Condenses old turns/);
    expect(screen.getByTestId('compactor-policy-llm-summary')).toHaveTextContent('Lossy');
  });

  it('empty state offers Enable and no Save until enabled', async () => {
    const user = userEvent.setup();
    renderTab(base);
    expect(await screen.findByText(/Off: requests are sent as they are/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    await user.click(screen.getByRole('switch', { name: /Enable compactor/ }));
    expect(screen.getByDisplayValue('80')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    const payload = (mockUpdate.mock.calls[0] as [string, { compactor: { mode: string; targetPercent: number; contextCheck: boolean } }])[1];
    expect(payload.compactor).toMatchObject({ mode: 'if-needed', targetPercent: 80, contextCheck: true });
  });

  it('read-only without optimizers:manage: form disabled, no Save', async () => {
    setAuth(['optimizers:read']);
    renderTab(withCompactor);
    expect(await screen.findByDisplayValue('70')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(screen.getByRole('switch', { name: /Enable compactor/ })).toBeDisabled();
    // Shared sortable list in read-only: order buttons disabled, no remove.
    expect(screen.getByRole('list', { name: 'Policies' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Move item 2 up' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Remove Condense' })).toBeNull();
  });

  it('read-only without router:write too', async () => {
    setAuth(['optimizers:read', 'optimizers:manage']);
    renderTab(withCompactor);
    expect(await screen.findByDisplayValue('70')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });

  it('no optimizers:read shows the permission message and loads nothing', () => {
    setAuth([]);
    renderTab(withCompactor);
    expect(screen.getByText(/don't have permission to view the compactor/i)).toBeInTheDocument();
    expect(mockGetModels).not.toHaveBeenCalled();
  });

  it('enabled llm-summary without a model blocks the save', async () => {
    const user = userEvent.setup();
    renderTab(withCompactor);
    await screen.findByDisplayValue('70');
    expect(screen.getByLabelText('Summary model')).toBeDisabled();
    await user.click(screen.getByRole('switch', { name: 'LLM summary' }));
    expect(screen.getByLabelText('Summary model')).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(screen.getAllByText(/Pick a summary model/).length).toBeGreaterThan(0);
    await user.selectOptions(screen.getByLabelText('Summary model'), 'openai/gpt-4o-mini');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    expect((mockUpdate.mock.calls[0] as [string, { compactor: { summaryModelId: string } }])[1].compactor.summaryModelId).toBe('openai/gpt-4o-mini');
  });

  it('adds a catalog policy not yet in the list and removes one', async () => {
    const user = userEvent.setup();
    renderTab(withCompactor);
    await screen.findByDisplayValue('70');
    await user.selectOptions(screen.getByLabelText('+ Add policy'), 'truncate-oldest');
    expect(screen.getByTestId('compactor-policy-truncate-oldest')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Remove Condense' }));
    expect(screen.queryByTestId('compactor-policy-condense')).toBeNull();
  });

  it('reorders policies with the shared sortable list and saves the new order', async () => {
    const user = userEvent.setup();
    renderTab(withCompactor);
    await screen.findByDisplayValue('70');
    expect(screen.queryByRole('button', { name: 'Move up' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Move item 1 up' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Move item 1 down' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    const sent = (mockUpdate.mock.calls[0] as [string, { compactor: { policies: { id: string }[] } }])[1].compactor.policies;
    expect(sent.map(p => p.id)).toEqual(['condense', 'clear-tool-results', 'llm-summary']);
  });

  it('shows the real error when the save fails', async () => {
    const user = userEvent.setup();
    mockUpdate.mockRejectedValue(new Error('boom from api'));
    renderTab(withCompactor);
    await user.click(await screen.findByRole('button', { name: 'Save' }));
    expect(await screen.findByText('boom from api')).toBeInTheDocument();
  });

  it('rejects a target outside 10..100 client-side', async () => {
    const user = userEvent.setup();
    renderTab(withCompactor);
    const target = await screen.findByDisplayValue('70');
    await user.clear(target);
    await user.type(target, '5');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(mockUpdate).not.toHaveBeenCalled();
  });
});
