import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../api', () => ({
  getSpendGroups: vi.fn(),
  getRouters: vi.fn(),
  createSpendGroup: vi.fn(),
  updateSpendGroup: vi.fn(),
  deleteSpendGroup: vi.fn(),
}));
vi.mock('../AuthContext', () => ({ useAuth: vi.fn() }));

import { SpendGroupsPage } from './SpendGroupsPage';
import { getSpendGroups, getRouters, createSpendGroup, deleteSpendGroup } from '../api';
import { useAuth } from '../AuthContext';

const mockGroups = vi.mocked(getSpendGroups as () => Promise<unknown>);
const mockRouters = vi.mocked(getRouters as () => Promise<unknown>);
const mockCreate = vi.mocked(createSpendGroup as (...a: unknown[]) => Promise<unknown>);
const mockDelete = vi.mocked(deleteSpendGroup as (...a: unknown[]) => Promise<unknown>);
const mockUseAuth = vi.mocked(useAuth);

const calls = (value: number) => ({ metric: 'calls', windowType: 'period', period: 'daily', value });
const org = { id: 'g-org', name: 'Acme', description: 'Whole company', routerIds: ['r1'], limits: [calls(10)], usage: [{ metric: 'calls', window: 'daily', value: 10, current: 10, remaining: 0 }], createdAt: '2026-01-01' };
const team = { id: 'g-team', name: 'Team A', parentId: 'g-org', routerIds: ['r2'], limits: [calls(5)], usage: [{ metric: 'calls', window: 'daily', value: 5, current: 2, remaining: 3 }], createdAt: '2026-01-01' };

function setAuth(perms: string[]) {
  mockUseAuth.mockReturnValue({ can: vi.fn((p: string) => perms.includes(p)) } as unknown as ReturnType<typeof useAuth>);
}

beforeEach(() => {
  mockGroups.mockResolvedValue([team, org]);
  mockRouters.mockResolvedValue([{ id: 'r1', name: 'Router One' }, { id: 'r2', name: 'Router Two' }, { id: 'r3', name: 'Router Three' }, { id: 'o1', name: 'Orch', kind: 'orchestrator' }]);
  mockCreate.mockResolvedValue({});
  mockDelete.mockResolvedValue(undefined);
  setAuth(['spend-groups:read', 'spend-groups:manage']);
});
afterEach(() => vi.clearAllMocks());

describe('SpendGroupsPage', () => {
  it('lists groups parent first with router names and a reached badge', async () => {
    render(<SpendGroupsPage />);
    await waitFor(() => expect(screen.getByText('Acme')).toBeInTheDocument());
    const names = screen.getAllByRole('row').map(r => r.textContent ?? '');
    expect(names.findIndex(t => t.includes('Acme'))).toBeLessThan(names.findIndex(t => t.includes('Team A')));
    expect(screen.getByText('Router One')).toBeInTheDocument();
    expect(screen.getAllByText('Limit reached')).toHaveLength(1);
  });

  it('shows the empty state', async () => {
    mockGroups.mockResolvedValue([]);
    render(<SpendGroupsPage />);
    await waitFor(() => expect(screen.getByText(/No spend groups yet/)).toBeInTheDocument());
  });

  it('read-only user: no create button, no row menu, no failing request', async () => {
    setAuth(['spend-groups:read']);
    render(<SpendGroupsPage />);
    await waitFor(() => expect(screen.getByText('Acme')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /New spend group/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Actions for/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Edit / })).toBeNull();
  });

  it('without read permission it shows the notice and makes no request', async () => {
    setAuth([]);
    render(<SpendGroupsPage />);
    expect(await screen.findByText(/don't have permission to view spend groups/)).toBeInTheDocument();
    expect(mockGroups).not.toHaveBeenCalled();
  });

  it('creates a group: name required, then POST with the name', async () => {
    const user = userEvent.setup();
    render(<SpendGroupsPage />);
    await user.click(await screen.findByRole('button', { name: /New spend group/ }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByText('Name is required')).toBeInTheDocument();
    expect(mockCreate).not.toHaveBeenCalled();
    await user.type(screen.getByLabelText('Name'), 'Platform');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ name: 'Platform', parentId: null, routerIds: [], limits: [] })));
  });

  it('shows the service error with its field', async () => {
    mockCreate.mockRejectedValue(Object.assign(new Error('x'), { fields: [{ path: 'name', message: 'taken' }] }));
    const user = userEvent.setup();
    render(<SpendGroupsPage />);
    await user.click(await screen.findByRole('button', { name: /New spend group/ }));
    await user.type(screen.getByLabelText('Name'), 'Acme');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('name: taken')).toBeInTheDocument();
  });

  it('deletes after confirmation', async () => {
    const user = userEvent.setup();
    render(<SpendGroupsPage />);
    await user.click(await screen.findByRole('button', { name: 'Actions for Team A' }));
    await user.click(screen.getByRole('menuitem', { name: /Delete/ }));
    await user.click(screen.getByRole('button', { name: /Confirm|Delete/, hidden: false }));
    await waitFor(() => expect(mockDelete).toHaveBeenCalledWith('g-team'));
  });

  it('edit is a visible row action, not in the ⋯ menu, and opens the form filled', async () => {
    const user = userEvent.setup();
    render(<SpendGroupsPage />);
    await user.click(await screen.findByRole('button', { name: 'Actions for Team A' }));
    expect(screen.queryByRole('menuitem', { name: /Edit/ })).toBeNull();
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: 'Edit Team A' }));
    expect(screen.getByText('Edit spend group')).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('Team A');
  });
});
