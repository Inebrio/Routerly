import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';

vi.mock('../api', () => ({
  getSpendLimits: vi.fn(), getSpendLimit: vi.fn(), createSpendLimit: vi.fn(), updateSpendLimit: vi.fn(), deleteSpendLimit: vi.fn(),
  getSpendGroups: vi.fn(), getUsers: vi.fn(), getModels: vi.fn(), getRouters: vi.fn(), deleteSpendGroup: vi.fn(),
}));
vi.mock('../AuthContext', () => ({ useAuth: vi.fn() }));

import { SpendLimitsPage } from './SpendLimitsPage';
import { SpendLimitFormPage } from './SpendLimitFormPage';
import { SpendGroupsPage } from './SpendGroupsPage';
import * as api from '../api';
import { useAuth } from '../AuthContext';

const m = <T,>(fn: T) => fn as unknown as ReturnType<typeof vi.fn>;

const calls = (value: number) => ({ metric: 'calls', windowType: 'period', period: 'daily', value });
const used = (current: number, value: number) => ({ metric: 'calls', window: 'daily', value, current, remaining: value - current });
const entry = (over: Record<string, unknown>) => ({ origin: 'limit', limits: [calls(10)], usage: [used(2, 10)], orphan: false, ...over });
const mine = entry({ id: 'l1', userId: 'u1', userEmail: 'ada@x.io', limits: [calls(1)], usage: [used(1, 1)] });
const both = entry({ id: 'l2', userId: 'u2', userEmail: 'bob@x.io', modelId: 'openai/gpt', modelName: 'gpt' });
const orphan = entry({ id: 'l3', userId: 'uuid-gone', usage: [], orphan: true });
const ceiling = entry({ origin: 'group', id: 'g1', spendGroupId: 'g1', spendGroupName: 'Acme' });
const modelCap = entry({ origin: 'model', id: 'openai/big', modelId: 'openai/big', modelName: 'big' });
const ALL = ['spend-groups:read', 'spend-groups:manage', 'user:read', 'model:read', 'model:write'];

function setAuth(perms: string[]) {
  m(useAuth).mockReturnValue({ can: (p: string) => perms.includes(p) });
}

beforeEach(() => {
  m(api.getSpendLimits).mockResolvedValue([mine, both, orphan, ceiling, modelCap]);
  m(api.getSpendLimit).mockResolvedValue(both);
  m(api.createSpendLimit).mockResolvedValue({});
  m(api.updateSpendLimit).mockResolvedValue({});
  m(api.deleteSpendLimit).mockResolvedValue(undefined);
  m(api.getUsers).mockResolvedValue([{ id: 'u1', email: 'ada@x.io' }, { id: 'u2', email: 'bob@x.io' }]);
  m(api.getModels).mockResolvedValue([{ id: 'openai/gpt' }]);
  m(api.getSpendGroups).mockResolvedValue([{ id: 'g1', name: 'Acme', routerIds: [], limits: [], usage: [] }]);
  m(api.getRouters).mockResolvedValue([]);
  setAuth(ALL);
});
afterEach(() => vi.clearAllMocks());

const LIST = '/dashboard/spend-limits';
function renderAt(path: string) {
  const router = createMemoryRouter([
    { path: '/dashboard/spend-groups', element: <SpendGroupsPage /> },
    { path: LIST, element: <SpendLimitsPage /> },
    { path: `${LIST}/new`, element: <SpendLimitFormPage /> },
    { path: `${LIST}/:id`, element: <SpendLimitFormPage /> },
  ], { initialEntries: [path] });
  render(<RouterProvider router={router} />);
  return router;
}
const row = (text: RegExp) => screen.getAllByRole('row').find(r => text.test(r.textContent ?? ''))!;

describe('SpendLimitsPage', () => {
  it('lists every origin with consumption, each edited in its own place', async () => {
    renderAt(LIST);
    await screen.findByText(/ada@x\.io/);
    expect(screen.getByRole('tab', { name: 'Limits' })).toHaveClass('active');
    expect(within(row(/ada@/)).getByText('Limit reached')).toBeInTheDocument();
    expect(within(row(/ada@/)).getByRole('link', { name: /^Edit/ })).toHaveAttribute('href', `${LIST}/l1`);
    expect(within(row(/Acme/)).getByRole('link', { name: /^Edit/ })).toHaveAttribute('href', '/dashboard/spend-groups/g1/edit');
    expect(within(row(/openai\/big/)).getByRole('link', { name: /^Edit/ })).toHaveAttribute('href', '/dashboard/models/openai%2Fbig');
    expect(within(row(/Acme/)).queryByRole('button', { name: /^Delete/ })).toBeNull();
    expect(within(row(/openai\/big/)).queryByRole('button', { name: /^Delete/ })).toBeNull();
  });

  it('marks a deleted target without showing its id', async () => {
    renderAt(LIST);
    await screen.findByText(/ada@x\.io/);
    expect(screen.getByText('deleted')).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('uuid-gone');
  });

  it('model rows need model:write to be edited', async () => {
    setAuth(ALL.filter(p => p !== 'model:write'));
    renderAt(LIST);
    await screen.findByText(/ada@x\.io/);
    expect(within(row(/openai\/big/)).queryByRole('link', { name: /^Edit/ })).toBeNull();
  });

  it('read only: no controls, only the list is requested', async () => {
    setAuth(['spend-groups:read', 'model:read']);
    renderAt(LIST);
    await screen.findByText(/ada@x\.io/);
    expect(screen.queryByRole('link', { name: /^Edit|New limit/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Delete/ })).toBeNull();
    expect(api.getUsers).not.toHaveBeenCalled();
    expect(api.getModels).not.toHaveBeenCalled();
  });

  it('without spend-groups:read it makes no request', async () => {
    setAuth([]);
    renderAt(LIST);
    expect(await screen.findByText(/don't have permission to view spend limits/)).toBeInTheDocument();
    expect(api.getSpendLimits).not.toHaveBeenCalled();
  });

  it('empty state links to the creation page', async () => {
    m(api.getSpendLimits).mockResolvedValue([]);
    renderAt(LIST);
    const empty = await screen.findByTestId('empty-state');
    expect(within(empty).getByRole('link', { name: /New limit/ })).toHaveAttribute('href', `${LIST}/new`);
  });

  it('filters by user and goes back to page 1', async () => {
    const user = userEvent.setup();
    m(api.getSpendLimits).mockResolvedValue(Array.from({ length: 30 }, (_, i) => entry({ id: `x${i}`, userId: `id${i}`, userEmail: `p${i}@x.io` })));
    renderAt(LIST);
    await screen.findByText(/p0@x\.io/);
    await user.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByText(/p29@x\.io/)).toBeInTheDocument();
    await user.click(screen.getByRole('combobox', { name: 'Filter by user' }));
    await user.click(screen.getByRole('option', { name: 'p3@x.io' }));
    expect(screen.getAllByRole('row')).toHaveLength(2);
  });

  it('deletes after confirmation', async () => {
    const user = userEvent.setup();
    renderAt(LIST);
    await screen.findByText(/ada@x\.io/);
    await user.click(within(row(/ada@/)).getByRole('button', { name: /^Delete/ }));
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(api.deleteSpendLimit).toHaveBeenCalledWith('l1'));
  });

  it('deleting a group says how many limits stay orphaned', async () => {
    const user = userEvent.setup();
    m(api.getSpendGroups).mockResolvedValue([{ id: 'g1', name: 'Acme', routerIds: [], limits: [], usage: [], affectedSpendLimits: 2 }]);
    renderAt('/dashboard/spend-groups');
    expect(screen.getByRole('tab', { name: 'Groups' })).toHaveClass('active');
    await user.click(await screen.findByRole('button', { name: 'Delete Acme' }));
    expect(screen.getByText(/2 spend limits/)).toBeInTheDocument();
  });
});

describe('SpendLimitFormPage', () => {
  const pick = async (user: ReturnType<typeof userEvent.setup>, field: string, option: string) => {
    await user.click(await screen.findByRole('combobox', { name: field }));
    await user.click(screen.getByRole('option', { name: option }));
  };
  const addLimit = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getByRole('button', { name: /Add limit/ }));
    await user.type(screen.getByLabelText('Max cost'), '5');
  };

  it('creates a user limit, omitting the empty targets', async () => {
    const user = userEvent.setup();
    const router = renderAt(`${LIST}/new`);
    await pick(user, 'User', 'ada@x.io');
    await addLimit(user);
    await user.click(screen.getByRole('button', { name: /Save/ }));
    await waitFor(() => expect(api.createSpendLimit).toHaveBeenCalledWith({ userId: 'u1', limits: [{ metric: 'cost', windowType: 'period', period: 'hourly', value: 5 }] }));
    await waitFor(() => expect(router.state.location.pathname).toBe(LIST));
  });

  it('edits a user and model limit; a cleared target is sent as null', async () => {
    const user = userEvent.setup();
    renderAt(`${LIST}/l2`);
    expect(await screen.findByRole('combobox', { name: 'User' })).toHaveTextContent('bob@x.io');
    const model = screen.getByRole('combobox', { name: 'Model' });
    expect(model).toHaveTextContent('openai/gpt');
    await user.click(within(model).getByRole('button', { name: 'Clear' }));
    await user.click(screen.getByRole('button', { name: /Save/ }));
    await waitFor(() => expect(api.updateSpendLimit).toHaveBeenCalledWith('l2', expect.objectContaining({ userId: 'u2', modelId: null, spendGroupId: null })));
  });

  it('asks for a limit before any request', async () => {
    const user = userEvent.setup();
    renderAt(`${LIST}/new`);
    await pick(user, 'User', 'ada@x.io');
    await user.click(screen.getByRole('button', { name: /Save/ }));
    expect(screen.getByRole('alert')).toHaveTextContent('Add at least one limit');
    expect(api.createSpendLimit).not.toHaveBeenCalled();
  });

  // `request()` of api.ts has already translated the sentence: the page shows it, never the English fields.
  it.each(['spend_limit_duplicate', 'spend_limit_scope_invalid', 'user_not_found'])('shows the sentence of %s, not its fields', async (code) => {
    const text = `translated ${code}`;
    const user = userEvent.setup();
    m(api.createSpendLimit).mockRejectedValue(Object.assign(new Error(text), { code, fields: [{ path: 'userId', message: 'english' }] }));
    renderAt(`${LIST}/new`);
    await screen.findByRole('combobox', { name: 'User' });
    await addLimit(user);
    await user.click(screen.getByRole('button', { name: /Save/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent(text);
  });

  it('keeps an orphan editable without showing its id', async () => {
    m(api.getSpendLimit).mockResolvedValue(orphan);
    renderAt(`${LIST}/l3`);
    expect(await screen.findByRole('combobox', { name: 'User' })).toHaveTextContent('Deleted user');
    expect(document.body.textContent).not.toContain('uuid-gone');
  });

  it('read only: disabled with the notice and no list requests', async () => {
    setAuth(['spend-groups:read', 'user:read', 'model:read']);
    renderAt(`${LIST}/l2`);
    expect(await screen.findByRole('note', {})).toHaveTextContent('spend-groups:manage');
    expect(screen.queryByRole('button', { name: /Save|Add limit/ })).toBeNull();
    for (const select of screen.getAllByRole('combobox')) expect(select).toHaveAttribute('aria-disabled', 'true');
    expect(api.getUsers).not.toHaveBeenCalled();
    expect(api.getModels).not.toHaveBeenCalled();
    expect(api.getSpendGroups).not.toHaveBeenCalled();
  });

  it('manage without user:read: the user field is disabled and names the permission', async () => {
    setAuth(['spend-groups:read', 'spend-groups:manage', 'model:read']);
    renderAt(`${LIST}/new`);
    expect(await screen.findByRole('combobox', { name: 'User' })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByText(/user:read/)).toBeInTheDocument();
    expect(api.getUsers).not.toHaveBeenCalled();
  });

  it('read only cannot open the creation page', async () => {
    setAuth(['spend-groups:read']);
    renderAt(`${LIST}/new`);
    expect(await screen.findByText(/don't have permission to create spend limits/)).toBeInTheDocument();
  });

  it('unknown id shows not found', async () => {
    m(api.getSpendLimit).mockRejectedValue(Object.assign(new Error('Spend limit not found. It may have been deleted.'), { code: 'spend_limit_not_found', status: 404 }));
    renderAt(`${LIST}/nope`);
    expect(await screen.findByRole('alert')).toHaveTextContent('Spend limit not found');
  });
});
