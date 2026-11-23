import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route, Outlet } from 'react-router-dom';
import { RouterCallConfigTab } from './RouterCallConfigTab';

vi.mock('../../api', () => ({ updateRouter: vi.fn(), getProfiles: vi.fn(), getModels: () => Promise.resolve([]) }));
vi.mock('../../AuthContext', () => ({ useAuth: vi.fn() }));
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

import { updateRouter, getProfiles } from '../../api';
import { useAuth } from '../../AuthContext';

const mockUpdate = vi.mocked(updateRouter as (...a: unknown[]) => Promise<unknown>);
const mockProfiles = vi.mocked(getProfiles as (...a: unknown[]) => Promise<unknown>);
const mockUseAuth = vi.mocked(useAuth);
const setRouter = vi.fn();

const base = { id: 'r1', name: 'Test', kind: 'router', models: [{ modelId: 'openai/gpt-4o' }] };
const withCfg = { ...base, callConfig: { enabled: true, tiers: { low: { effort: 'low' }, high: { effort: 'high' } } } };

function renderTab(router: Record<string, unknown>) {
  function Wrapper() { return <Outlet context={{ router, setRouter }} />; }
  return render(
    <MemoryRouter initialEntries={['/dashboard/routers/r1/call-config']}>
      <Routes>
        <Route path="/dashboard/routers/:id" element={<Wrapper />}>
          <Route path="call-config" element={<RouterCallConfigTab />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockUseAuth.mockReturnValue({ can: () => true } as unknown as ReturnType<typeof useAuth>);
  mockUpdate.mockResolvedValue({ ...withCfg });
  mockProfiles.mockResolvedValue([]);
});

describe('RouterCallConfigTab (ROUT-841)', () => {
  it('explains the feature first: not a routing policy, not automatic', () => {
    renderTab(base);
    const intro = screen.getByTestId('call-config-intro');
    expect(intro).toHaveTextContent(/not a routing policy/i);
    expect(intro).toHaveTextContent(/not automatic/i);
    expect(intro).toHaveTextContent(/off by default/i);
  });

  it('save sends callConfig only when changed, with identity fields', async () => {
    renderTab(withCfg);
    const save = screen.getByRole('button', { name: /save call settings/i });
    expect(save).toBeDisabled();
    fireEvent.change(screen.getAllByRole('spinbutton')[0]!, { target: { value: '2048' } });
    await userEvent.click(save);
    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    expect(mockUpdate).toHaveBeenCalledWith('r1', { name: 'Test', models: base.models, callConfig: { enabled: true, tiers: { low: { effort: 'low', maxOutputTokens: 2048 }, high: { effort: 'high' } } } });
    expect(setRouter).toHaveBeenCalled();
  });

  it('shows the preview with the tier a request falls in, and warns on low tier + effort high', async () => {
    renderTab(withCfg);
    expect(screen.getByTestId('call-config-preview-result')).toHaveTextContent('1000 tokens is Tier Low');
    expect(screen.getByTestId('call-config-preview-result')).toHaveTextContent('Effort low');
    fireEvent.change(screen.getByLabelText('Input tokens of the example request'), { target: { value: '20000' } });
    expect(screen.getByTestId('call-config-preview-result')).toHaveTextContent('Tier High');
    expect(screen.queryByTestId('call-config-incoherent')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Low Effort'), { target: { value: 'high' } });
    expect(screen.getByTestId('call-config-incoherent')).toHaveTextContent(/Low tier asks for effort High/);
    // non blocking: save still works
    expect(screen.getByRole('button', { name: /save call settings/i })).not.toBeDisabled();
  });

  it('links the evidence in Usage filtered on the router', () => {
    renderTab(withCfg);
    expect(screen.getByRole('link', { name: /calls in usage/i })).toHaveAttribute('href', '/dashboard/usage?router=r1');
  });

  it('read-only without router:write: no save button', () => {
    mockUseAuth.mockReturnValue({ can: () => false } as unknown as ReturnType<typeof useAuth>);
    renderTab(withCfg);
    expect(screen.queryByRole('button', { name: /save call settings/i })).not.toBeInTheDocument();
    screen.getAllByRole('spinbutton').forEach(i => { if (i.getAttribute('aria-label')?.match(/Low|Medium|High/)) expect(i).toBeDisabled(); });
  });

  it('with a bound profile shows the profile config read-only with a link', async () => {
    mockProfiles.mockResolvedValue([{ id: 'p1', kind: 'routing', label: 'P', callConfig: { enabled: true, tiers: {} } }]);
    renderTab({ ...withCfg, routingProfileId: 'p1' });
    await waitFor(() => expect(screen.getByRole('link', { name: /edit profile/i })).toHaveAttribute('href', '/dashboard/routers/profiles/p1'));
    expect(screen.queryByRole('button', { name: /save call settings/i })).not.toBeInTheDocument();
  });
});
