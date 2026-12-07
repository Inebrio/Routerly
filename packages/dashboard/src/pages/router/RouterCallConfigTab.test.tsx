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
const withCfg = { ...base, callConfig: { enabled: true, policies: [{ type: 'tokens', enabled: true }], tiers: { low: { effort: 'low' }, medium: { effort: 'medium' }, high: { effort: 'high' } } } };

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
  it('explains the feature in one sentence and starts disabled, with no policy on (ROUT-306)', () => {
    renderTab(base);
    expect(screen.getByTestId('call-config-intro')).toHaveTextContent(/decides HOW the chosen model is called/i);
    expect(screen.getByRole('switch', { name: /enable call configuration/i })).not.toBeChecked();
    expect(screen.queryByTestId('call-config-policies')).toBeNull();
  });

  it('save sends callConfig only when changed, with identity fields', async () => {
    renderTab(withCfg);
    const save = screen.getByRole('button', { name: /save call settings/i });
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole('switch', { name: /^Apply Verbosity/ }));
    await userEvent.click(save);
    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    expect(mockUpdate).toHaveBeenCalledWith('r1', { name: 'Test', models: base.models, callConfig: { enabled: true, policies: [{ type: 'tokens', enabled: true }], tiers: { low: { effort: 'low', verbosity: 'low' }, medium: { effort: 'medium', verbosity: 'medium' }, high: { effort: 'high', verbosity: 'high' } } } });
    expect(setRouter).toHaveBeenCalled();
  });

  it('shows the preview with the tier a request falls in', async () => {
    renderTab(withCfg);
    expect(screen.getByTestId('call-config-preview-result')).toHaveTextContent('1000 tokens is tier Low');
    expect(screen.getByTestId('call-config-preview-result')).toHaveTextContent('Effort low');
    fireEvent.change(screen.getByLabelText('Input tokens of the example request'), { target: { value: '20000' } });
    expect(screen.getByTestId('call-config-preview-result')).toHaveTextContent('tier High');
  });

  it('a config with per-level values saved before shows the notice and can be made automatic, then saved', async () => {
    renderTab({ ...base, callConfig: { enabled: true, policies: [], tiers: { low: { effort: 'high' }, high: { effort: 'high' } } } });
    expect(screen.getByTestId('call-config-custom')).toHaveTextContent('Effort');
    fireEvent.click(screen.getByRole('button', { name: 'Make automatic' }));
    expect(screen.queryByTestId('call-config-custom')).not.toBeInTheDocument();
    expect(screen.getByRole('switch', { name: /^Apply Effort/ })).toBeChecked();
    expect(screen.getByRole('button', { name: /save call settings/i })).not.toBeDisabled();
  });

  it('a router file edited by hand (on, no policies): one change saves the policies explicitly, all off, and the save is accepted by the API contract', async () => {
    const { policies: _p, ...noPolicies } = withCfg.callConfig;
    renderTab({ ...base, callConfig: noPolicies });
    fireEvent.click(screen.getByRole('switch', { name: /^Apply Verbosity/ }));
    await userEvent.click(screen.getByRole('button', { name: /save call settings/i }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    expect((mockUpdate.mock.calls[0]![1] as { callConfig: { policies: unknown } }).callConfig.policies).toEqual([{ type: 'tokens', enabled: false }, { type: 'llm', enabled: false }, { type: 'decision', enabled: false }]);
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

describe('RouterCallConfigTab — fixed effort per task (ROUT-1252)', () => {
  it('a new router: enabling preselects the switch and Save sends fixedEffortPerTask true', async () => {
    renderTab(base);
    fireEvent.click(screen.getByRole('switch', { name: /enable call configuration/i }));
    expect(screen.getByRole('switch', { name: /^Fixed effort per task/ })).toBeChecked();
    await userEvent.click(screen.getByRole('button', { name: /save call settings/i }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    expect((mockUpdate.mock.calls[0]![1] as { callConfig: { fixedEffortPerTask?: boolean } }).callConfig.fixedEffortPerTask).toBe(true);
  });
  it('a router with a saved configuration without the field shows it off', () => {
    renderTab(withCfg);
    expect(screen.getByRole('switch', { name: /^Fixed effort per task/ })).not.toBeChecked();
  });
  it('with keepModelInToolLoop on the note says pinned rounds already keep the effort; also on an inherited profile', async () => {
    renderTab({ ...withCfg, keepModelInToolLoop: true });
    expect(screen.getByTestId('call-config-fixed-effort-pinned')).toBeInTheDocument();
    mockProfiles.mockResolvedValue([{ id: 'p1', kind: 'routing', label: 'P', callConfig: withCfg.callConfig }]);
    renderTab({ ...base, keepModelInToolLoop: true, routingProfileId: 'p1' });
    await waitFor(() => expect(screen.getAllByTestId('call-config-fixed-effort-pinned')).toHaveLength(2));
  });
  it('without router:write the switch is visible and disabled, and no save button', () => {
    mockUseAuth.mockReturnValue({ can: (p: string) => p !== 'router:write' } as unknown as ReturnType<typeof useAuth>);
    renderTab({ ...withCfg, callConfig: { ...withCfg.callConfig, fixedEffortPerTask: true } });
    const sw = screen.getByRole('switch', { name: /^Fixed effort per task/ });
    expect(sw).toBeChecked();
    expect(sw).toBeDisabled();
    expect(screen.queryByRole('button', { name: /save call settings/i })).toBeNull();
  });
});
