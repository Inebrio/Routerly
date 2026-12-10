import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../../api', () => ({ updateExperimentToken: vi.fn(), getUsers: vi.fn() }));
vi.mock('../../AuthContext', () => ({ useAuth: vi.fn() }));
vi.mock('./ExperimentLayout', () => ({ useExperiment: vi.fn() }));
const navigate = vi.fn();
vi.mock('react-router-dom', async (orig) => ({ ...(await orig<typeof import('react-router-dom')>()), useNavigate: () => navigate, useParams: () => ({ tokenId: 't1' }) }));

import { ExperimentTokenEditPage } from './ExperimentTokenEditPage';
import { updateExperimentToken, getUsers } from '../../api';
import { useAuth } from '../../AuthContext';
import { useExperiment } from './ExperimentLayout';

const experiment = { id: 'exp-1', name: 'E', variants: [], tokens: [{ id: 't1', tokenSnippet: 'sk-rt-abc', userId: 'u1', createdAt: '2026-07-01T00:00:00.000Z' }] };
const setExperiment = vi.fn();
const setAuth = (perms: string[]) => vi.mocked(useAuth).mockReturnValue({ can: (p: string) => perms.includes(p) } as unknown as ReturnType<typeof useAuth>);

beforeEach(() => {
  vi.mocked(getUsers).mockResolvedValue([{ id: 'u1', email: 'ann@example.com' }, { id: 'u2', email: 'bob@example.com' }] as never);
  vi.mocked(updateExperimentToken).mockResolvedValue({ ...experiment.tokens[0], userId: undefined } as never);
  vi.mocked(useExperiment).mockReturnValue({ experiment, setExperiment } as unknown as ReturnType<typeof useExperiment>);
  setAuth(['experiments:manage', 'user:read']);
});
afterEach(() => vi.clearAllMocks());

describe('ExperimentTokenEditPage', () => {
  it('removes the user: PUT with null, then back to the list', async () => {
    render(<ExperimentTokenEditPage />);
    await userEvent.click(await screen.findByRole('button', { name: /clear/i }));
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(updateExperimentToken).toHaveBeenCalledWith('exp-1', 't1', null));
    expect(navigate).toHaveBeenCalledWith('/dashboard/routers/experiments/exp-1/token');
  });

  it('assigns another user', async () => {
    render(<ExperimentTokenEditPage />);
    await userEvent.click(await screen.findByRole('combobox', { name: 'User' }));
    await userEvent.click(await screen.findByText('bob@example.com'));
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(updateExperimentToken).toHaveBeenCalledWith('exp-1', 't1', 'u2'));
  });

  it('a user deleted meanwhile is reported in words', async () => {
    vi.mocked(updateExperimentToken).mockRejectedValue(Object.assign(new Error('x'), { code: 'user_not_found' }));
    render(<ExperimentTokenEditPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText('That user no longer exists.')).toBeInTheDocument();
  });

  it('without experiments:manage: read-only, no save, no failed request', async () => {
    setAuth(['experiments:read']);
    render(<ExperimentTokenEditPage />);
    expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull();
    expect(screen.getByText(/experiments:manage/)).toBeInTheDocument();
    expect(getUsers).not.toHaveBeenCalled();
    expect(updateExperimentToken).not.toHaveBeenCalled();
  });
});
