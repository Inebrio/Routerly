import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

vi.mock('../api', () => ({ getUsers: vi.fn(), getSpendLimitsOf: vi.fn() }));
vi.mock('../AuthContext', () => ({ useAuth: vi.fn() }));

import { getUsers, getSpendLimitsOf } from '../api';
import { useAuth } from '../AuthContext';
import { TokenUserField } from './TokenUserField';
import { TokenUserBadge } from './TokenUserBadge';
import { TargetSpendLimits } from './TargetSpendLimits';

const users = [{ id: 'u1', email: 'ann@example.com' }, { id: 'u2', email: 'bob@example.com' }];
function setAuth(perms: string[]) {
  vi.mocked(useAuth).mockReturnValue({ can: (p: string) => perms.includes(p) } as unknown as ReturnType<typeof useAuth>);
}
beforeEach(() => { vi.mocked(getUsers).mockResolvedValue(users as never); });
afterEach(() => vi.clearAllMocks());

describe('TokenUserField', () => {
  it('chooses and clears the user with user:read', async () => {
    setAuth(['user:read']);
    const onChange = vi.fn();
    const { rerender } = render(<TokenUserField value="" onChange={onChange} writable />);
    await waitFor(() => expect(getUsers).toHaveBeenCalledTimes(1));
    await userEvent.click(screen.getByRole('combobox', { name: 'User' }));
    await userEvent.click(await screen.findByText('bob@example.com'));
    expect(onChange).toHaveBeenCalledWith('u2');
    rerender(<TokenUserField value="u2" onChange={onChange} writable />);
    await userEvent.click(screen.getByRole('button', { name: /clear/i }));
    expect(onChange).toHaveBeenLastCalledWith('');
  });

  it('read-only form: no clear button, disabled, still names the user', async () => {
    setAuth(['user:read']);
    render(<TokenUserField value="u1" onChange={vi.fn()} writable={false} />);
    expect(await screen.findByText('ann@example.com')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'User' })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.queryByRole('button', { name: /clear/i })).toBeNull();
  });

  it('without user:read never requests the list and says which permission is missing', () => {
    setAuth([]);
    render(<TokenUserField value="u1" onChange={vi.fn()} writable />);
    expect(getUsers).not.toHaveBeenCalled();
    expect(screen.getByRole('combobox', { name: 'User' })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByText(/user:read/)).toBeInTheDocument();
  });

  it('warns on a passthrough router that user limits do not apply', () => {
    setAuth(['user:read']);
    render(<TokenUserField value="" onChange={vi.fn()} writable passthrough />);
    expect(screen.getByText('Limits do not apply to passthrough routers.')).toBeInTheDocument();
  });
});

describe('TokenUserBadge', () => {
  it('shows the email, the short id without a name, nothing without a user', () => {
    const { container, rerender } = render(<TokenUserBadge userId="u1" names={{ u1: 'ann@example.com' }} />);
    expect(screen.getByText('ann@example.com')).toBeInTheDocument();
    rerender(<TokenUserBadge userId="abcdef123456" names={{}} />);
    expect(screen.getByText('abcdef12')).toBeInTheDocument();
    rerender(<TokenUserBadge names={{}} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('TargetSpendLimits', () => {
  const entry = { origin: 'limit', id: 'l1', userId: 'u1', userEmail: 'ann@example.com', modelId: 'gpt-x', modelName: 'gpt-x', orphan: false,
    limits: [{ metric: 'cost', windowType: 'period', period: 'monthly', value: 10 }], usage: [{ current: 4, remaining: 6 }] };
  const view = (target: { userId: string } | { modelId: string }) =>
    render(<MemoryRouter><TargetSpendLimits target={target} /></MemoryRouter>);

  it('lists the limits of a user with consumption and links to the edit page with spend-groups:manage', async () => {
    setAuth(['spend-groups:read', 'spend-groups:manage']);
    vi.mocked(getSpendLimitsOf).mockResolvedValue([entry, { ...entry, id: 'g', origin: 'group' }] as never);
    view({ userId: 'u1' });
    expect(await screen.findByText('Model: gpt-x')).toBeInTheDocument();
    expect(getSpendLimitsOf).toHaveBeenCalledWith({ userId: 'u1' });
    expect(screen.getAllByRole('link')).toHaveLength(1);
    expect(screen.getByRole('link')).toHaveAttribute('href', '/dashboard/spend-limits/l1');
  });

  it('on a model shows the user of each limit; read-only has no link', async () => {
    setAuth(['spend-groups:read']);
    vi.mocked(getSpendLimitsOf).mockResolvedValue([entry] as never);
    view({ modelId: 'gpt-x' });
    expect(await screen.findByText('User: ann@example.com')).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('says so when there are none', async () => {
    setAuth(['spend-groups:read']);
    vi.mocked(getSpendLimitsOf).mockResolvedValue([]);
    view({ userId: 'u1' });
    expect(await screen.findByText('No limits yet.')).toBeInTheDocument();
  });

  it('without spend-groups:read renders nothing and makes no request', () => {
    setAuth([]);
    const { container } = view({ userId: 'u1' });
    expect(container).toBeEmptyDOMElement();
    expect(getSpendLimitsOf).not.toHaveBeenCalled();
  });
});
