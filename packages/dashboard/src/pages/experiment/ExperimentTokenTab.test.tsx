import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../../api', () => ({
  getClients: vi.fn(async () => ({ enabled: true, clients: [{ baseUrl: 'http://192.168.1.37:3000' }], advertisedAddresses: [], baseUrlSource: 'request', baseUrlLoopback: false })),
  deleteExperimentToken: vi.fn(),
}));

const navigate = vi.fn();
vi.mock('react-router-dom', async (orig) => ({ ...(await orig<typeof import('react-router-dom')>()), useNavigate: () => navigate }));
vi.mock('../../AuthContext', () => ({ useAuth: vi.fn() }));
vi.mock('./ExperimentLayout', () => ({ useExperiment: vi.fn() }));

vi.mock('../../components/ConfirmDialog', () => ({
  ConfirmDialog: ({ message, onConfirm, onCancel }: { message: string; onConfirm: () => void; onCancel: () => void }) => (
    <div data-testid="confirm-dialog">
      <span>{message}</span>
      <button onClick={onConfirm}>Confirm</button>
      <button onClick={onCancel}>Cancel</button>
    </div>
  ),
}));

import { ExperimentTokenTab } from './ExperimentTokenTab';
import { deleteExperimentToken } from '../../api';
import { useAuth } from '../../AuthContext';
import { useExperiment } from './ExperimentLayout';

const mockDelete = vi.mocked(deleteExperimentToken as (...a: unknown[]) => Promise<unknown>);
const mockUseAuth = vi.mocked(useAuth);
const mockUseExperiment = vi.mocked(useExperiment);

const token = { id: 't1', tokenSnippet: 'sk-rt-abc', createdAt: '2026-07-01T00:00:00.000Z', lastUsedAt: '2026-07-20T00:00:00.000Z' };
const experiment = {
  id: 'exp-1', name: 'Cheap vs premium',
  variants: [], tokens: [token], createdAt: '2026-07-01T00:00:00.000Z',
};

const setExperiment = vi.fn();

function setContext(value: unknown) {
  mockUseExperiment.mockReturnValue({ experiment: value, setExperiment } as unknown as ReturnType<typeof useExperiment>);
}

function setAuth(perms: string[]) {
  mockUseAuth.mockReturnValue({ can: vi.fn((p: string) => perms.includes(p)) } as unknown as ReturnType<typeof useAuth>);
}

/** The component sends a state updater; run it to see what it would have stored. */
function lastUpdate(previous: unknown) {
  const calls = setExperiment.mock.calls;
  const fn = calls[calls.length - 1]![0] as (p: unknown) => unknown;
  return fn(previous) as { tokens: { id: string }[] };
}

beforeEach(() => {
  mockDelete.mockResolvedValue(undefined);
  setAuth(['experiments:read', 'experiments:manage']);
  setContext(experiment);
});

afterEach(() => vi.clearAllMocks());

describe('ExperimentTokenTab', () => {
  it('lists the existing tokens with their snippet and usage dates', () => {
    render(<ExperimentTokenTab />);
    expect(screen.getByText('sk-rt-abc')).toBeInTheDocument();
    expect(screen.getByText('Created')).toBeInTheDocument();
    expect(screen.getByText('Last used')).toBeInTheDocument();
  });

  it('the base URL is the gateway address of the dashboard (ROUT-1283)', async () => {
    render(<ExperimentTokenTab />);
    expect(await screen.findByText('http://192.168.1.37:3000/v1')).toBeInTheDocument();
  });

  it('says "Never used" for a token with no recorded call (RLY-634)', () => {
    setContext({ ...experiment, tokens: [{ ...token, lastUsedAt: undefined }] });
    render(<ExperimentTokenTab />);
    expect(screen.getByText('Never used')).toBeInTheDocument();
  });

  it('shows the empty state with no tokens', () => {
    setContext({ ...experiment, tokens: [] });
    render(<ExperimentTokenTab />);
    expect(screen.getByText(/No tokens on this experiment/)).toBeInTheDocument();
  });

  it('New token opens its own page (L5), nothing is created in the tab', async () => {
    const user = userEvent.setup();
    render(<ExperimentTokenTab />);
    await user.click(screen.getByRole('button', { name: /new token/i }));
    expect(navigate).toHaveBeenCalledWith('/dashboard/routers/experiments/exp-1/token/new');
  });

  it('revokes a token after confirmation', async () => {
    const user = userEvent.setup();
    render(<ExperimentTokenTab />);
    await user.click(screen.getByTitle('Revoke token'));
    expect(screen.getByText(/Revoke token "sk-rt-abc\.\.\."/)).toBeInTheDocument();
    await user.click(screen.getByText('Confirm'));
    await waitFor(() => expect(mockDelete).toHaveBeenCalledWith('exp-1', 't1'));
    expect(lastUpdate(experiment).tokens).toEqual([]);
  });

  it('cancels a revoke', async () => {
    const user = userEvent.setup();
    render(<ExperimentTokenTab />);
    await user.click(screen.getByTitle('Revoke token'));
    await user.click(screen.getByText('Cancel'));
    expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument();
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it('reports a failed revoke', async () => {
    mockDelete.mockRejectedValue(new Error('Not found'));
    const user = userEvent.setup();
    render(<ExperimentTokenTab />);
    await user.click(screen.getByTitle('Revoke token'));
    await user.click(screen.getByText('Confirm'));
    await waitFor(() => expect(screen.getByText('Not found')).toBeInTheDocument());
  });

  it('offers no create or revoke without the manage permission', () => {
    setAuth(['experiments:read']);
    render(<ExperimentTokenTab />);
    expect(screen.queryByRole('button', { name: /new token/i })).not.toBeInTheDocument();
    expect(screen.queryByTitle('Revoke token')).not.toBeInTheDocument();
  });

  it('renders nothing until the layout has the experiment', () => {
    setContext(null);
    const { container } = render(<ExperimentTokenTab />);
    expect(container).toBeEmptyDOMElement();
  });
});
