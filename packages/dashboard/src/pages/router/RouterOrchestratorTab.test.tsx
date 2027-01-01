import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route, Outlet } from 'react-router-dom';
import { RouterOrchestratorTab } from './RouterOrchestratorTab';

let mockCanWrite = true;
vi.mock('../../AuthContext', () => ({
  useAuth: () => ({ can: (p: string) => (p === 'router:write' ? mockCanWrite : true) }),
}));

vi.mock('../../api', () => ({
  getRouters: vi.fn(),
  updateRouter: vi.fn(),
}));

// ponytail: mock useUnsavedChanges — blocker not needed in unit tests
vi.mock('../../hooks/useUnsavedChanges', () => ({
  useUnsavedChanges: vi.fn(() => ({ isBlocked: false, proceed: vi.fn(), reset: vi.fn() })),
  UnsavedChangesModal: ({ onConfirm, onCancel }: { onConfirm: () => void; onCancel: () => void }) => (
    <div data-testid="unsaved-modal">
      <button onClick={onConfirm}>Leave anyway</button>
      <button onClick={onCancel}>Stay</button>
    </div>
  ),
}));

// ponytail: mock SearchableSelect as a plain <select> so options/onChange are testable
vi.mock('../../components/SearchableSelect', () => ({
  SearchableSelect: ({
    options,
    value,
    onChange,
    placeholder,
  }: {
    options: { value: string; label: string }[];
    value: string;
    onChange: (v: string) => void;
    placeholder?: string;
  }) => (
    <select
      data-testid={`searchable-${placeholder ?? 'select'}`}
      value={value}
      onChange={e => onChange(e.target.value)}
    >
      <option value="">—</option>
      {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  ),
}));

import { getRouters, updateRouter } from '../../api';

const mockGetRouters = vi.mocked(getRouters as () => Promise<unknown>);
const mockUpdateRouter = vi.mocked(updateRouter as (...a: unknown[]) => Promise<unknown>);

const orchestrator = {
  id: 'orch-1',
  name: 'My Orchestrator',
  kind: 'orchestrator',
  models: [],
  candidates: [],
};

const allRouters = [
  orchestrator,
  { id: 'router-a', name: 'Router A', kind: 'router', models: [] },
  { id: 'router-b', name: 'Router B', kind: 'router', models: [] },
  { id: 'orch-2', name: 'Other Orchestrator', kind: 'orchestrator', models: [] },
];

function renderTab(router: Record<string, unknown> = orchestrator) {
  const setRouter = vi.fn();
  function LayoutWrapper() {
    return <Outlet context={{ router, setRouter }} />;
  }
  return {
    setRouter,
    ...render(
      <MemoryRouter initialEntries={[`/dashboard/routers/${router.id}/orchestrator`]}>
        <Routes>
          <Route path="/dashboard/routers/:id" element={<LayoutWrapper />}>
            <Route path="orchestrator" element={<RouterOrchestratorTab />} />
          </Route>
        </Routes>
      </MemoryRouter>
    ),
  };
}

beforeEach(() => {
  mockCanWrite = true;
  mockGetRouters.mockResolvedValue(allRouters);
  mockUpdateRouter.mockResolvedValue({ ...orchestrator });
});

afterEach(() => vi.clearAllMocks());

describe('RouterOrchestratorTab — empty state', () => {
  it('shows empty-state message when the router has no candidates', async () => {
    renderTab();
    await waitFor(() =>
      expect(screen.getByText(/No candidate routers yet/i)).toBeTruthy()
    );
  });
});

describe('RouterOrchestratorTab — candidate options (AC7 opacity + kind filter)', () => {
  it('offers only routers of kind "router" — not other orchestrators, not itself', async () => {
    renderTab();
    await waitFor(() => screen.getByRole('button', { name: /Add candidate/i }));
    await userEvent.click(screen.getByRole('button', { name: /Add candidate/i }));

    const select = await screen.findByTestId('searchable-Select router');
    const optionLabels = Array.from(select.querySelectorAll('option')).map(o => o.textContent);

    expect(optionLabels).toContain('Router A');
    expect(optionLabels).toContain('Router B');
    expect(optionLabels).not.toContain('My Orchestrator');
    expect(optionLabels).not.toContain('Other Orchestrator');
  });
});

describe('RouterOrchestratorTab — add row and save', () => {
  it('adds a row and calls updateRouter with the candidates payload on save', async () => {
    renderTab();
    await waitFor(() => screen.getByRole('button', { name: /Add candidate/i }));
    await userEvent.click(screen.getByRole('button', { name: /Add candidate/i }));

    const select = await screen.findByTestId('searchable-Select router');
    await userEvent.selectOptions(select, 'router-b');

    await userEvent.click(screen.getByRole('button', { name: /Save candidates/i }));

    await waitFor(() =>
      expect(mockUpdateRouter).toHaveBeenCalledWith(
        'orch-1',
        expect.objectContaining({ candidates: [{ routerId: 'router-b' }] })
      )
    );
  });
});

describe('RouterOrchestratorTab — per-candidate limits', () => {
  it('adds a limit to a candidate and includes it in the save payload', async () => {
    renderTab();
    await waitFor(() => screen.getByRole('button', { name: /Add candidate/i }));
    await userEvent.click(screen.getByRole('button', { name: /Add candidate/i }));

    const select = await screen.findByTestId('searchable-Select router');
    await userEvent.selectOptions(select, 'router-b');

    await userEvent.click(screen.getByRole('button', { name: /Usage limits for this candidate/i }));
    await userEvent.click(screen.getByRole('button', { name: /Add limit/i }));

    const maxInput = document.querySelector('input[placeholder="10.00"]') as HTMLInputElement;
    await userEvent.type(maxInput, '5');

    await userEvent.click(screen.getByRole('button', { name: /Save candidates/i }));

    await waitFor(() =>
      expect(mockUpdateRouter).toHaveBeenCalledWith(
        'orch-1',
        expect.objectContaining({
          candidates: [expect.objectContaining({
            routerId: 'router-b',
            limits: [{ metric: 'cost', windowType: 'period', period: 'hourly', value: 5 }],
          })],
        })
      )
    );
  });

  it('loads existing candidate limits and omits the key entirely when cleared', async () => {
    const withLimits = {
      ...orchestrator,
      candidates: [{ routerId: 'router-a', limits: [{ metric: 'cost', windowType: 'period', period: 'daily', value: 10 }] }],
    };
    renderTab(withLimits);
    await waitFor(() => screen.getByRole('button', { name: /Usage limits for this candidate/i }));
    expect(screen.getByText('1 limit')).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: /Usage limits for this candidate/i }));
    const maxInput = document.querySelector('input[value="10"]') as HTMLInputElement;
    await userEvent.clear(maxInput);

    await userEvent.click(screen.getByRole('button', { name: /Save candidates/i }));

    await waitFor(() =>
      expect(mockUpdateRouter).toHaveBeenCalledWith(
        'orch-1',
        expect.objectContaining({
          candidates: [{ routerId: 'router-a' }],
        })
      )
    );
  });
});

describe('RouterOrchestratorTab — candidates only (ROUT-937)', () => {
  it('has no ranking nor policy editor and points at the Routing tab', async () => {
    renderTab({ ...orchestrator, policies: [{ type: 'health', enabled: true }], rankingAlgorithm: 'default' });
    await screen.findByRole('button', { name: /Add candidate/i });
    expect(screen.queryByTestId('searchable-Add a policy...')).not.toBeInTheDocument();
    expect(screen.queryByText('Health policy')).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue('Default')).not.toBeInTheDocument();
    expect(screen.getByText(/The order of this list breaks ties.*in the Routing tab/)).toBeInTheDocument();
  });

  it('saves the candidates without sending policies or ranking, so the stored ones stay', async () => {
    renderTab({ ...orchestrator, policies: [{ type: 'health', enabled: true }], rankingAlgorithm: 'decision-model' });
    await userEvent.click(await screen.findByRole('button', { name: /Save candidates/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalled());
    const payload = mockUpdateRouter.mock.calls[0]![1] as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(['candidates', 'models', 'name', 'revision']);
  });
});

describe('RouterOrchestratorTab — save failure', () => {
  it('renders the server error message verbatim on a failed save', async () => {
    mockUpdateRouter.mockRejectedValueOnce(new Error('An orchestrator cannot target itself'));
    renderTab();
    await waitFor(() => screen.getByRole('button', { name: /Add candidate/i }));
    await userEvent.click(screen.getByRole('button', { name: /Add candidate/i }));
    await userEvent.click(screen.getByRole('button', { name: /Save candidates/i }));

    await waitFor(() =>
      expect(screen.getByText('An orchestrator cannot target itself')).toBeTruthy()
    );
  });

  it('shows a generic message when a non-Error is thrown', async () => {
    mockUpdateRouter.mockRejectedValueOnce('string error');
    renderTab();
    await waitFor(() => screen.getByRole('button', { name: /Add candidate/i }));
    await userEvent.click(screen.getByRole('button', { name: /Add candidate/i }));
    await userEvent.click(screen.getByRole('button', { name: /Save candidates/i }));

    await waitFor(() =>
      expect(screen.getByText('Error saving orchestrator candidates')).toBeTruthy()
    );
  });
});

describe('RouterOrchestratorTab — without router:write', () => {
  it('disables every control and hides Save', async () => {
    mockCanWrite = false;
    const { container } = renderTab();
    await screen.findByRole('button', { name: /Add candidate/i });
    expect(container.querySelector('fieldset')).toBeDisabled();
    expect(screen.queryByRole('button', { name: /Save candidates/i })).not.toBeInTheDocument();
  });

  it('shows the candidate limits open, since their toggle cannot be used (RLY-644)', async () => {
    mockCanWrite = false;
    renderTab({
      ...orchestrator,
      candidates: [{ routerId: 'router-a', limits: [{ metric: 'cost', windowType: 'period', period: 'daily', value: 10 }] }],
    });
    expect(await screen.findByDisplayValue('10')).toBeDisabled();
  });
});
