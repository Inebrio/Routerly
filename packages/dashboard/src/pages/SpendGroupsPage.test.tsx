import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';

vi.mock('../api', () => ({
  getSpendGroups: vi.fn(),
  getRouters: vi.fn(),
  createSpendGroup: vi.fn(),
  updateSpendGroup: vi.fn(),
  deleteSpendGroup: vi.fn(),
  // The trend has its own tests (components/SpendGroupTrend.test.tsx): here only what the page asks of it.
  getSpendGroupDashboard: vi.fn(() => new Promise(() => {})),
}));
vi.mock('../AuthContext', () => ({ useAuth: vi.fn() }));

import { SpendGroupsPage } from './SpendGroupsPage';
import { SpendGroupFormPage } from './SpendGroupFormPage';
import { SpendGroupDetailPage } from './SpendGroupDetailPage';
import { getSpendGroups, getRouters, createSpendGroup, updateSpendGroup, deleteSpendGroup, getSpendGroupDashboard } from '../api';
import { useAuth } from '../AuthContext';

const mockGroups = vi.mocked(getSpendGroups as () => Promise<unknown>);
const mockRouters = vi.mocked(getRouters as () => Promise<unknown>);
const mockCreate = vi.mocked(createSpendGroup as (...a: unknown[]) => Promise<unknown>);
const mockUpdate = vi.mocked(updateSpendGroup as (...a: unknown[]) => Promise<unknown>);
const mockDelete = vi.mocked(deleteSpendGroup as (...a: unknown[]) => Promise<unknown>);
const mockDashboard = vi.mocked(getSpendGroupDashboard);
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
  mockUpdate.mockResolvedValue({});
  mockDelete.mockResolvedValue(undefined);
  setAuth(['spend-groups:read', 'spend-groups:manage', 'router:read']);
});
afterEach(() => vi.clearAllMocks());

/** List and form pages on a data router (the form's unsaved-changes guard needs one). */
function renderAt(path: string) {
  const router = createMemoryRouter([
    { path: '/dashboard/spend-groups', element: <SpendGroupsPage /> },
    { path: '/dashboard/spend-groups/new', element: <SpendGroupFormPage /> },
    { path: '/dashboard/spend-groups/:id', element: <SpendGroupDetailPage /> },
    { path: '/dashboard/spend-groups/:id/edit', element: <SpendGroupFormPage /> },
  ], { initialEntries: [path] });
  render(<RouterProvider router={router} />);
  return router;
}
const LIST = '/dashboard/spend-groups';

describe('SpendGroupsPage', () => {
  it('lists groups parent first with router names and a reached badge', async () => {
    renderAt(LIST);
    await waitFor(() => expect(screen.getByText('Acme')).toBeInTheDocument());
    const names = screen.getAllByRole('row').map(r => r.textContent ?? '');
    expect(names.findIndex(t => t.includes('Acme'))).toBeLessThan(names.findIndex(t => t.includes('Team A')));
    expect(screen.getByText('Router One')).toBeInTheDocument();
    expect(screen.getAllByText('Limit reached')).toHaveLength(1);
  });

  it('shows the empty state', async () => {
    mockGroups.mockResolvedValue([]);
    renderAt(LIST);
    await waitFor(() => expect(screen.getByText(/No spend groups yet/)).toBeInTheDocument());
  });

  it('empty state offers "Create the first group" and links to the form', async () => {
    mockGroups.mockResolvedValue([]);
    renderAt(LIST);
    expect(await screen.findByRole('link', { name: /Create the first group/ })).toHaveAttribute('href', '/dashboard/spend-groups/new');
  });

  it('empty state has no create action without the manage permission', async () => {
    setAuth(['spend-groups:read']);
    mockGroups.mockResolvedValue([]);
    renderAt(LIST);
    await screen.findByText(/No spend groups yet/);
    expect(screen.queryByRole('link', { name: /Create the first group/ })).not.toBeInTheDocument();
  });

  it('explains what spend groups are for, open by default; the title stays visible when folded', async () => {
    renderAt(LIST);
    expect(await screen.findByRole('heading', { name: 'What spend groups are for' })).toBeVisible();
    expect(screen.getByText(/Assign the routers whose requests must count/)).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'What spend groups are for' }));
    expect(screen.getByRole('heading', { name: 'What spend groups are for' })).toBeVisible();
    expect(screen.getByText(/Assign the routers whose requests must count/)).not.toBeVisible();
  });

  it('remembers a folded guide per user across visits', async () => {
    mockUseAuth.mockReturnValue({ can: (p: string) => p === 'spend-groups:read', user: { id: 'u-7' } } as unknown as ReturnType<typeof useAuth>);
    renderAt(LIST);
    await userEvent.click(await screen.findByRole('button', { name: 'What spend groups are for' }));
    expect(localStorage.getItem('lr-spend-groups-guide:u-7')).toBe('false');
    cleanup();
    renderAt(LIST);
    expect(await screen.findByRole('button', { name: 'What spend groups are for' })).toHaveAttribute('aria-expanded', 'false');
    localStorage.removeItem('lr-spend-groups-guide:u-7');
  });

  it('the intro links Usage, where the requests of the group are, only for who can read it', async () => {
    setAuth(['spend-groups:read', 'report:read']);
    renderAt(LIST);
    expect(await screen.findByRole('link', { name: 'Usage' })).toHaveAttribute('href', '/dashboard/usage');
  });

  it('without report:read the intro names Usage as plain text', async () => {
    setAuth(['spend-groups:read']);
    renderAt(LIST);
    await screen.findByRole('heading', { name: 'What spend groups are for' });
    expect(screen.queryByRole('link', { name: 'Usage' })).toBeNull();
    expect(screen.getByText((_, el) => el?.tagName === 'LI' && /open Usage to see the requests/.test(el.textContent ?? ''))).toBeVisible();
  });

  it('shows cost usage as money, not as a raw float', async () => {
    mockGroups.mockResolvedValue([{ ...org, limits: [{ metric: 'cost', windowType: 'period', period: 'monthly', value: 500 }], usage: [{ metric: 'cost', window: 'monthly', value: 500, current: 12.345678, remaining: 487.65 }] }]);
    renderAt(LIST);
    expect(await screen.findByText('used: $12.3457')).toBeInTheDocument();
  });

  it('row actions are visible buttons, with no ⋯ menu', async () => {
    renderAt(LIST);
    expect(await screen.findByRole('link', { name: 'Edit Team A' })).toHaveAttribute('href', '/dashboard/spend-groups/g-team/edit');
    expect(screen.getByRole('button', { name: 'Delete Team A' })).toBeVisible();
    expect(screen.queryByRole('button', { name: /Actions for/ })).toBeNull();
    expect(screen.getByRole('link', { name: /New spend group/ })).toHaveAttribute('href', '/dashboard/spend-groups/new');
  });

  it('read-only user: no create, edit or delete actions, no failing request', async () => {
    setAuth(['spend-groups:read']);
    renderAt(LIST);
    await waitFor(() => expect(screen.getByText('Acme')).toBeInTheDocument());
    expect(screen.queryByRole('link', { name: /New spend group/ })).toBeNull();
    expect(screen.queryByRole('link', { name: /^Edit / })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Delete / })).toBeNull();
  });

  it('without read permission it shows the notice and makes no request', async () => {
    setAuth([]);
    renderAt(LIST);
    expect(await screen.findByText(/don't have permission to view spend groups/)).toBeInTheDocument();
    expect(mockGroups).not.toHaveBeenCalled();
  });

  it('deletes after confirmation', async () => {
    const user = userEvent.setup();
    renderAt(LIST);
    await user.click(await screen.findByRole('button', { name: 'Delete Team A' }));
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(mockDelete).toHaveBeenCalledWith('g-team'));
  });
});

describe('SpendGroups row click', () => {
  const rowOf = async (name: string) => (await screen.findByRole('link', { name })).closest('tr')!;

  it('opens the detail on click and on Enter, also with read permission only', async () => {
    setAuth(['spend-groups:read']);
    const router = renderAt(LIST);
    await userEvent.click((await rowOf('Team A')).cells[1]!);
    await waitFor(() => expect(router.state.location.pathname).toBe(`${LIST}/g-team`));
    cleanup();
    const again = renderAt(LIST);
    (await rowOf('Acme')).focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(again.state.location.pathname).toBe(`${LIST}/g-org`));
  });

  it('the row buttons keep their own action', async () => {
    const router = renderAt(LIST);
    await userEvent.click(await screen.findByRole('button', { name: 'Delete Team A' }));
    expect(router.state.location.pathname).toBe(LIST);
  });
});

describe('spend group trend entry points (ROUT-1395)', () => {
  it('every row has a visible Trend button, with or without the manage permission; Edit only with it', async () => {
    const user = userEvent.setup();
    setAuth(['spend-groups:read']);
    const router = renderAt(LIST);
    const button = await screen.findByRole('link', { name: 'Trend Acme' });
    expect(button).toHaveClass('btn');
    expect(screen.queryByRole('link', { name: 'Edit Acme' })).toBeNull();
    await user.click(button);
    expect(router.state.location.pathname).toBe(`${LIST}/g-org`);
    cleanup();
    setAuth(['spend-groups:read', 'spend-groups:manage']);
    renderAt(LIST);
    expect(await screen.findByRole('link', { name: 'Edit Acme' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Trend Acme' })).toBeInTheDocument();
  });

  it('the edit page links to the trend of the group, a new group has none', async () => {
    renderAt(`${LIST}/g-team/edit`);
    expect(await screen.findByRole('link', { name: 'Trend' })).toHaveAttribute('href', `${LIST}/g-team`);
    cleanup();
    renderAt(`${LIST}/new`);
    await screen.findByLabelText('Name');
    expect(screen.queryByRole('link', { name: 'Trend' })).toBeNull();
  });

  it('a group whose routers are all in a sub-group counts as having routers; router names are not asked without router:read', async () => {
    setAuth(['spend-groups:read']);
    mockGroups.mockResolvedValue([{ ...org, routerIds: [] }, team]);
    mockDashboard.mockResolvedValueOnce({
      group: { id: 'g-org', name: 'Acme', path: ['Acme'], routerIds: [], childIds: ['g-team'] }, limits: [], selectedLimit: null, window: null, series: null,
      totals: { calls: 0 }, breakdown: { byRouter: [], byModel: [], byGroup: [] }, scoped: false,
    } as never);
    renderAt(`${LIST}/g-org`);
    expect(await screen.findByText('No calls in this window')).toBeInTheDocument();
    expect(screen.queryByText('This group has no routers')).toBeNull();
    expect(mockRouters).not.toHaveBeenCalled();
  });
});

describe('SpendGroupDetailPage', () => {
  it('shows parent, sub-groups, routers, the trend of the first limit and the limits naming the group', async () => {
    mockGroups.mockResolvedValue([org, { ...team, affectedSpendLimits: 2 }]);
    renderAt(`${LIST}/g-team`);
    expect(await screen.findByRole('heading', { level: 1, name: 'Team A' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Acme' })).toHaveAttribute('href', `${LIST}/g-org`);
    expect(screen.getByText('Router Two')).toBeInTheDocument();
    expect(mockDashboard).toHaveBeenCalledWith('g-team', { limit: 0 });
    expect(screen.getByText(/2 spend limits/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Edit' })).toHaveAttribute('href', `${LIST}/g-team/edit`);
    cleanup();
    renderAt(`${LIST}/g-org`);
    expect(await screen.findByRole('link', { name: 'Team A' })).toHaveAttribute('href', `${LIST}/g-team`);
    expect(screen.getByText('Whole company')).toBeInTheDocument();
  });

  it('empty group says so in every section, router names failing only counts the routers', async () => {
    mockGroups.mockResolvedValue([{ id: 'g1', name: 'Bare', routerIds: [], limits: [], usage: [], createdAt: '2026-01-01' }]);
    renderAt(`${LIST}/g1`);
    await screen.findByRole('heading', { level: 1, name: 'Bare' });
    expect(screen.getByText('No routers')).toBeInTheDocument();
    expect(mockDashboard).toHaveBeenCalledWith('g1', {});
    expect(screen.getByText('None (top level)')).toBeInTheDocument();
    expect(screen.getByText('No sub-groups')).toBeInTheDocument();
    cleanup();
    mockGroups.mockResolvedValue([org]);
    mockRouters.mockRejectedValue(new Error('down'));
    renderAt(`${LIST}/g-org`);
    expect(await screen.findByText('1 router')).toBeInTheDocument();
    expect(screen.queryByText('r1')).toBeNull();
  });

  it('the list counts a router the reader cannot see, never shows a piece of its id', async () => {
    mockGroups.mockResolvedValue([{ ...org, routerIds: ['r1', 'hidden-router-id'] }]);
    renderAt(LIST);
    expect(await screen.findByText('Router One, 1 router')).toBeInTheDocument();
    expect(screen.queryByText(/hidden/)).toBeNull();
  });

  it('a router the reader cannot see is counted next to the named ones, never shown as its id', async () => {
    mockGroups.mockResolvedValue([{ ...org, routerIds: ['r1', 'hidden-router-id'] }]);
    renderAt(`${LIST}/g-org`);
    expect(await screen.findByText('Router One')).toBeInTheDocument();
    expect(screen.getByText('1 router')).toBeInTheDocument();
    expect(screen.queryByText(/hidden/)).toBeNull();
  });

  it('without router:read the routers are counted, never shown as pieces of their ids', async () => {
    setAuth(['spend-groups:read']);
    renderAt(`${LIST}/g-org`);
    await waitFor(() => expect(screen.getByText('1 router')).toBeInTheDocument());
    expect(screen.queryByText('r1')).not.toBeInTheDocument();
  });

  it('read-only user sees the detail without Edit or Delete', async () => {
    setAuth(['spend-groups:read']);
    renderAt(`${LIST}/g-team`);
    await screen.findByRole('heading', { level: 1, name: 'Team A' });
    expect(screen.queryByRole('link', { name: 'Edit' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Delete/ })).toBeNull();
  });

  it('without read permission it shows the notice and makes no request', async () => {
    setAuth([]);
    renderAt(`${LIST}/g-team`);
    expect(await screen.findByText(/don't have permission to view spend groups/)).toBeInTheDocument();
    expect(mockGroups).not.toHaveBeenCalled();
  });

  it('unknown id shows not found, a failed load shows its error', async () => {
    renderAt(`${LIST}/nope`);
    expect(await screen.findByText(/Spend group not found/)).toBeInTheDocument();
    // The header's back link and the empty state's action.
    expect(screen.getAllByRole('link', { name: 'Back to spend groups' })).toHaveLength(2);
    cleanup();
    mockGroups.mockRejectedValue(new Error('service down'));
    renderAt(`${LIST}/g-team`);
    expect(await screen.findByRole('alert')).toHaveTextContent('service down');
    expect(screen.queryByText(/Spend group not found/)).toBeNull();
  });

  it('deletes after confirmation and goes back to the list; a refusal stays on the page', async () => {
    const user = userEvent.setup();
    mockDelete.mockRejectedValueOnce(new Error('refused'));
    const router = renderAt(`${LIST}/g-org`);
    await user.click(await screen.findByRole('button', { name: /Delete/ }));
    expect(screen.getByText(/child groups move up to its parent/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('refused');
    await user.click(screen.getByRole('button', { name: /Delete/ }));
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(router.state.location.pathname).toBe(LIST));
    expect(mockDelete).toHaveBeenCalledWith('g-org');
  });
});

describe('SpendGroupFormPage', () => {
  it('creates a group on its own page: name required, then POST and back to the list', async () => {
    const user = userEvent.setup();
    const router = renderAt('/dashboard/spend-groups/new');
    expect(await screen.findByRole('heading', { name: 'New spend group' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Save/ }));
    expect(screen.getByText('Name is required')).toBeInTheDocument();
    expect(mockCreate).not.toHaveBeenCalled();
    await user.type(screen.getByLabelText('Name'), 'Platform');
    await user.click(screen.getByRole('button', { name: /Save/ }));
    await waitFor(() => expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ name: 'Platform', parentId: null, routerIds: [], limits: [] })));
    await waitFor(() => expect(router.state.location.pathname).toBe(LIST));
  });

  it('edits a group: form filled, PATCH with the id', async () => {
    const user = userEvent.setup();
    const router = renderAt('/dashboard/spend-groups/g-team/edit');
    expect(await screen.findByRole('heading', { name: 'Edit spend group' })).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('Team A');
    await user.clear(screen.getByLabelText('Name'));
    await user.type(screen.getByLabelText('Name'), 'Team B');
    await user.click(screen.getByRole('button', { name: /Save/ }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith('g-team', expect.objectContaining({ name: 'Team B', parentId: 'g-org', routerIds: ['r2'] })));
    await waitFor(() => expect(router.state.location.pathname).toBe(`${LIST}/g-team`));
  });

  it('shows the service error with its field', async () => {
    mockCreate.mockRejectedValue(Object.assign(new Error('x'), { code: 'validation_failed', fields: [{ path: 'name', message: 'taken' }] }));
    const user = userEvent.setup();
    renderAt('/dashboard/spend-groups/new');
    await user.type(await screen.findByLabelText('Name'), 'Acme');
    await user.click(screen.getByRole('button', { name: /Save/ }));
    expect(await screen.findByText('name: taken')).toBeInTheDocument();
  });

  it('shows the translated sentence of any other code, not the English fields', async () => {
    mockCreate.mockRejectedValue(Object.assign(new Error('Nome già usato'), { code: 'spend_group_name_taken', fields: [{ path: 'name', message: 'taken' }] }));
    const user = userEvent.setup();
    renderAt('/dashboard/spend-groups/new');
    await user.type(await screen.findByLabelText('Name'), 'Acme');
    await user.click(screen.getByRole('button', { name: /Save/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Nome già usato');
    expect(screen.queryByText('name: taken')).toBeNull();
  });

  it('asks before leaving with unsaved changes', async () => {
    const user = userEvent.setup();
    const router = renderAt('/dashboard/spend-groups/new');
    await user.type(await screen.findByLabelText('Name'), 'Draft');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/dashboard/spend-groups/new');
    await user.click(screen.getByRole('button', { name: 'Leave anyway' }));
    await waitFor(() => expect(router.state.location.pathname).toBe(LIST));
  });

  it('unknown id shows not found', async () => {
    renderAt('/dashboard/spend-groups/nope/edit');
    expect(await screen.findByText(/Spend group not found/)).toBeInTheDocument();
  });

  it('read-only user sees the form disabled without Save', async () => {
    setAuth(['spend-groups:read']);
    renderAt('/dashboard/spend-groups/g-team/edit');
    expect(await screen.findByLabelText('Name')).toBeDisabled();
    expect(screen.queryByRole('button', { name: /Save/ })).toBeNull();
    expect(screen.getByRole('note')).toHaveTextContent('spend-groups:manage');
  });

  it('read-only user cannot open the create page', async () => {
    setAuth(['spend-groups:read']);
    renderAt('/dashboard/spend-groups/new');
    expect(await screen.findByText(/don't have permission to create spend groups/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Name')).toBeNull();
  });
});
