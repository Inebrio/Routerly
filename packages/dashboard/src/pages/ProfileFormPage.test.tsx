import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SortableList } from '../components/SortableList';
import { MemoryRouter, Routes, Route } from 'react-router-dom';

vi.mock('../api', () => ({
  getProfiles: vi.fn(),
  createProfile: vi.fn(),
  updateProfile: vi.fn(),
  getModels: vi.fn(),
  getInstalledOptimizers: vi.fn(),
}));

const mockNavigate = vi.fn();
vi.mock('react-router-dom', async (importActual) => {
  const actual = await importActual<typeof import('react-router-dom')>();
  return { ...actual, useNavigate: () => mockNavigate };
});

vi.mock('../AuthContext', () => ({
  useAuth: vi.fn(),
}));

// The three config editors are covered by their own tests; here they only need
// to prove the right one is mounted for the selected kind.
vi.mock('../components/RoutingPoliciesEditor', () => ({
  // Same ordered list as the real editor, so the order buttons reach the saved body (ROUT-1346).
  RoutingPoliciesEditor: ({ policies, setPolicies }: { policies: { type: string }[]; setPolicies: (p: unknown[]) => void }) => (
    <div data-testid="routing-editor">
      <SortableList items={policies} getKey={(p: { type: string }) => p.type} onChange={setPolicies} ariaLabel="Policies" renderItem={(p: { type: string }) => <span>{p.type}</span>} />
    </div>
  ),
  mkPolicyId: () => 'pid',
}));
vi.mock('../components/RankingAlgorithmField', () => ({
  RankingAlgorithmField: ({ value, onChange }: { value?: string; onChange?: (v: string) => void }) => (
    <div>
      <span data-testid="ranking">{value}</span>
      <button type="button" onClick={() => onChange?.('alt')}>pick-alt</button>
    </div>
  ),
}));
vi.mock('../components/OptimizerStepsEditor', () => ({
  OptimizerStepsEditor: () => <div data-testid="optimizer-editor" />,
  buildOptimizerSteps: (rows: unknown[]) => rows,
  mergeOptimizerRows: (steps: unknown[]) => steps,
}));
vi.mock('../components/SecurityRulesEditor', () => ({
  SecurityRulesEditor: () => <div data-testid="security-editor" />,
  normalizeGuardActions: (r: unknown) => r,
  validateSecurityRules: () => ({ regexErrorsByRule: {}, moderationErrorIds: new Set() }),
}));

// ponytail: mock SearchableSelect as a plain <select> so onChange fires on selectOptions
vi.mock('../components/SearchableSelect', () => ({
  SearchableSelect: ({
    options,
    value,
    onChange,
    ariaLabel,
    disabled,
  }: {
    options: { value: string; label: string }[];
    value: string;
    onChange: (v: string) => void;
    ariaLabel?: string;
    disabled?: boolean;
  }) => (
    <select aria-label={ariaLabel ?? 'select'} value={value} disabled={disabled} onChange={e => onChange(e.target.value)}>
      {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  ),
}));

import { ProfileFormPage } from './ProfileFormPage';
import { getProfiles, createProfile, updateProfile, getModels, getInstalledOptimizers } from '../api';
import { useAuth } from '../AuthContext';

const mockGetProfiles = vi.mocked(getProfiles as () => Promise<unknown>);
const mockCreateProfile = vi.mocked(createProfile as (...a: unknown[]) => Promise<unknown>);
const mockUpdateProfile = vi.mocked(updateProfile as (...a: unknown[]) => Promise<unknown>);
const mockGetModels = vi.mocked(getModels as () => Promise<unknown>);
const mockGetInstalled = vi.mocked(getInstalledOptimizers as () => Promise<unknown>);
const mockUseAuth = vi.mocked(useAuth);

const routingProfile = {
  id: 'auto', kind: 'routing', version: 1, label: 'Auto', builtin: true,
  policies: [{ type: 'cheapest', enabled: true }],
  selector: 'argmax', fallbackStrategy: 'next-best',
};
const customRouting = {
  id: 'mine', kind: 'routing', version: 1, label: 'Mine', builtin: false,
  policies: [{ type: 'health', enabled: true }],
  selector: 'weighted-random', fallbackStrategy: 'abort',
};
const optimizerProfile = {
  id: 'opt', kind: 'optimizer', version: 1, label: 'Opt', builtin: false,
  optimizers: { steps: [{ id: 'ccr', enabled: true }] },
};
const securityProfile = {
  id: 'sec', kind: 'security', version: 1, label: 'Sec', builtin: false,
  guardrails: { rules: [{ type: 'regex', target: 'request', config: { patterns: ['x'] } }] },
  pii: { policies: [] },
};

function setAuth(perms: string[]) {
  mockUseAuth.mockReturnValue({
    can: vi.fn((p: string) => perms.includes(p)),
  } as unknown as ReturnType<typeof useAuth>);
}

/** Renders the page at an arbitrary URL so both create and edit routes are exercised. */
function renderPage(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/dashboard/routers/profiles/new" element={<ProfileFormPage />} />
        <Route path="/dashboard/routers/profiles/:id" element={<ProfileFormPage />} />
      </Routes>
    </MemoryRouter>
  );
}

beforeEach(() => {
  mockGetProfiles.mockResolvedValue([routingProfile, customRouting, optimizerProfile, securityProfile]);
  mockGetModels.mockResolvedValue([]);
  mockGetInstalled.mockResolvedValue([{ id: 'ccr', klass: 'recoverable', installed: true }]);
  mockCreateProfile.mockResolvedValue({ id: 'new-id' });
  mockUpdateProfile.mockResolvedValue({ id: 'mine' });
  setAuth(['profiles:read', 'profiles:manage']);
});

afterEach(() => vi.clearAllMocks());

describe('ProfileFormPage — create', () => {
  it('starts empty on the routing kind', async () => {
    renderPage('/dashboard/routers/profiles/new');
    await waitFor(() => expect(screen.getByText('New routing profile')).toBeInTheDocument());
    expect(screen.getByLabelText('Label')).toHaveValue('');
    expect(screen.getByTestId('routing-editor')).toBeInTheDocument();
  });

  it('is one form per kind, with no kind to pick', async () => {
    const { unmount } = renderPage('/dashboard/routers/profiles/new?kind=optimizer');
    await waitFor(() => expect(screen.getByText('New optimizer profile')).toBeInTheDocument());
    expect(screen.getByTestId('optimizer-editor')).toBeInTheDocument();
    expect(screen.queryByTestId('routing-editor')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Kind')).not.toBeInTheDocument();
    unmount();

    renderPage('/dashboard/routers/profiles/new?kind=security');
    await waitFor(() => expect(screen.getByText('New security profile')).toBeInTheDocument());
    expect(screen.getByTestId('security-editor')).toBeInTheDocument();
    expect(screen.queryByLabelText('Kind')).not.toBeInTheDocument();
  });

  it('creates a routing profile on the engine defaults: selector argmax, fallback next-best', async () => {
    const user = userEvent.setup();
    renderPage('/dashboard/routers/profiles/new');
    await waitFor(() => expect(screen.getByTestId('routing-editor')).toBeInTheDocument());
    expect(screen.getByLabelText('Selector')).toHaveValue('argmax');
    expect(screen.getByText(/always picks the model with the highest score/i)).toBeInTheDocument();
    expect(screen.getByLabelText('Fallback strategy')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await user.type(screen.getByLabelText('Label'), 'My Routing');
    await user.click(screen.getByRole('button', { name: /create profile/i }));
    await waitFor(() => expect(mockCreateProfile).toHaveBeenCalledWith({
      kind: 'routing', label: 'My Routing', policies: [], selector: 'argmax', fallbackStrategy: 'next-best',
    }));
    expect(mockNavigate).toHaveBeenCalledWith(expect.stringMatching(/^\/dashboard\/routers\/profiles\?kind=/));
  });

  it('opens on the kind the list was showing', async () => {
    renderPage('/dashboard/routers/profiles/new?kind=security');
    await waitFor(() => expect(screen.getByTestId('security-editor')).toBeInTheDocument());
  });

  it('creates a security profile with its guardrails and PII payload', async () => {
    const user = userEvent.setup();
    renderPage('/dashboard/routers/profiles/new?kind=security');
    await waitFor(() => expect(screen.getByTestId('security-editor')).toBeInTheDocument());
    await user.type(screen.getByLabelText('Label'), 'My Sec');
    await user.click(screen.getByRole('button', { name: /create profile/i }));
    await waitFor(() => expect(mockCreateProfile).toHaveBeenCalledWith({
      kind: 'security', label: 'My Sec', guardrails: { rules: [] }, pii: { policies: [] },
    }));
  });

  it('cannot be submitted without a label', async () => {
    renderPage('/dashboard/routers/profiles/new');
    await waitFor(() => expect(screen.getByTestId('routing-editor')).toBeInTheDocument());
    expect(screen.getByRole('button', { name: /create profile/i })).toBeDisabled();
  });

  it('surfaces create errors', async () => {
    mockCreateProfile.mockRejectedValue(new Error('create boom'));
    const user = userEvent.setup();
    renderPage('/dashboard/routers/profiles/new');
    await waitFor(() => expect(screen.getByTestId('routing-editor')).toBeInTheDocument());
    await user.type(screen.getByLabelText('Label'), 'X');
    await user.click(screen.getByRole('button', { name: /create profile/i }));
    await waitFor(() => expect(screen.getByText('create boom')).toBeInTheDocument());
  });

  it('cancel goes back to the list', async () => {
    const user = userEvent.setup();
    renderPage('/dashboard/routers/profiles/new');
    await waitFor(() => expect(screen.getByTestId('routing-editor')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mockNavigate).toHaveBeenCalledWith(expect.stringMatching(/^\/dashboard\/routers\/profiles\?kind=/));
  });
});

describe('ProfileFormPage — clone', () => {
  it('prefills the base profile config and stays on its kind', async () => {
    renderPage('/dashboard/routers/profiles/new?base=auto');
    await waitFor(() => expect(screen.getByLabelText('Label')).toHaveValue('Auto copy'));
    expect(screen.getByText('New routing profile')).toBeInTheDocument();
    expect(screen.getByTestId('routing-editor')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /create profile/i })).toBeInTheDocument();
  });

  it('saves a copy naming its source, so the models it already holds are not refused (ROUT-897)', async () => {
    const user = userEvent.setup();
    mockCreateProfile.mockResolvedValue({});
    renderPage('/dashboard/routers/profiles/new?base=opt');
    await waitFor(() => expect(screen.getByLabelText('Label')).toHaveValue('Opt copy'));
    await user.click(screen.getByRole('button', { name: /create profile/i }));
    await waitFor(() => expect(mockCreateProfile).toHaveBeenCalledWith(expect.objectContaining({ baseId: 'opt' })));
  });

  it('cloning an optimizer profile prefills its steps', async () => {
    renderPage('/dashboard/routers/profiles/new?base=opt');
    await waitFor(() => expect(screen.getByTestId('optimizer-editor')).toBeInTheDocument());
    expect(screen.getByLabelText('Label')).toHaveValue('Opt copy');
  });
});

describe('ProfileFormPage — edit', () => {
  it.each([
    ['an edit', '/dashboard/routers/profiles/sec', /save profile/i],
    ['a copy', '/dashboard/routers/profiles/new?base=sec', /create profile/i],
  ])('%s sends back the guardrail settings the page does not show (RLY-643)', async (_what, path, button) => {
    const user = userEvent.setup();
    const settings = { detectInjection: false, injectionScope: 'user' };
    mockGetProfiles.mockResolvedValue([{ ...securityProfile, guardrails: { ...settings, rules: [] } }]);
    renderPage(path);
    await waitFor(() => expect(screen.getByTestId('security-editor')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: button }));
    const sent = () => mockUpdateProfile.mock.calls[0]?.[1] ?? mockCreateProfile.mock.calls[0]?.[0];
    await waitFor(() => expect(sent()).toMatchObject({ guardrails: { ...settings, rules: [] } }));
  });

  it('loads the profile and saves the update', async () => {
    const user = userEvent.setup();
    renderPage('/dashboard/routers/profiles/mine');
    await waitFor(() => expect(screen.getByLabelText('Label')).toHaveValue('Mine'));
    expect(screen.getByText('Edit Mine')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/without trying any other model/);
    await user.clear(screen.getByLabelText('Label'));
    await user.type(screen.getByLabelText('Label'), 'Renamed');
    await user.click(screen.getByRole('button', { name: /save profile/i }));
    await waitFor(() => expect(mockUpdateProfile).toHaveBeenCalledWith('mine', {
      label: 'Renamed', policies: [{ type: 'health', enabled: true }], selector: 'weighted-random', fallbackStrategy: 'abort',
    }));
    expect(mockNavigate).toHaveBeenCalledWith(expect.stringMatching(/^\/dashboard\/routers\/profiles\?kind=/));
  });

  it('moves a policy down with the order buttons and saves that order (ROUT-1346)', async () => {
    const user = userEvent.setup();
    mockGetProfiles.mockResolvedValue([{ ...customRouting, policies: [{ type: 'health', enabled: true }, { type: 'cheapest', enabled: true }] }]);
    renderPage('/dashboard/routers/profiles/mine');
    await waitFor(() => expect(screen.getByLabelText('Label')).toHaveValue('Mine'));
    expect(screen.getByRole('button', { name: 'Move item 1 up' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Move item 2 down' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Move item 1 down' }));
    await user.click(screen.getByRole('button', { name: /save profile/i }));
    await waitFor(() => expect(mockUpdateProfile).toHaveBeenCalledWith('mine', expect.objectContaining({
      policies: [{ type: 'cheapest', enabled: true }, { type: 'health', enabled: true }],
    })));
  });

  it('saves an optimizer profile with its steps', async () => {
    const user = userEvent.setup();
    renderPage('/dashboard/routers/profiles/opt');
    await waitFor(() => expect(screen.getByTestId('optimizer-editor')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: /save profile/i }));
    await waitFor(() => expect(mockUpdateProfile).toHaveBeenCalledWith('opt', {
      label: 'Opt', optimizers: { steps: [{ id: 'ccr', enabled: true }] },
    }));
  });

  it('offers exactly two selectors and saves the chosen one', async () => {
    const user = userEvent.setup();
    renderPage('/dashboard/routers/profiles/new');
    await waitFor(() => expect(screen.getByTestId('routing-editor')).toBeInTheDocument());
    await user.type(screen.getByLabelText('Label'), 'R');
    const sel = screen.getByLabelText('Selector');
    expect(within(sel).getAllByRole('option').map(o => o.textContent)).toEqual(['Highest score (argmax)', 'Weighted random']);
    await user.selectOptions(sel, 'weighted-random');
    expect(screen.getByText(/picks randomly, weighted by score/i)).toBeInTheDocument();
    // same shared hint class as the twin fallback-strategy description (legible in both themes)
    expect(screen.getByText(/picks randomly, weighted by score/i)).toHaveClass('form-hint');
    await user.click(screen.getByRole('button', { name: /create profile/i }));
    await waitFor(() => expect(mockCreateProfile).toHaveBeenCalledWith(expect.objectContaining({ selector: 'weighted-random' })));
  });

  it('edit preloads the stored selector', async () => {
    renderPage('/dashboard/routers/profiles/mine');
    await waitFor(() => expect(screen.getByLabelText('Label')).toHaveValue('Mine'));
    expect(screen.getByLabelText('Selector')).toHaveValue('weighted-random');
  });

  it('built-in profiles are read-only', async () => {
    renderPage('/dashboard/routers/profiles/auto');
    await waitFor(() => expect(screen.getByLabelText('Label')).toBeDisabled());
    expect(screen.getByLabelText('Selector')).toBeDisabled();
    expect(screen.getByText(/Built-in profiles cannot be edited/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /save profile/i })).not.toBeInTheDocument();
  });

  it('reports an unknown profile id', async () => {
    renderPage('/dashboard/routers/profiles/ghost');
    await waitFor(() => expect(screen.getByText('Profile not found.')).toBeInTheDocument());
  });

  it('surfaces load errors', async () => {
    mockGetProfiles.mockRejectedValue(new Error('load boom'));
    renderPage('/dashboard/routers/profiles/mine');
    await waitFor(() => expect(screen.getByText('load boom')).toBeInTheDocument());
  });

  it('surfaces update errors', async () => {
    mockUpdateProfile.mockRejectedValue(new Error('update boom'));
    const user = userEvent.setup();
    renderPage('/dashboard/routers/profiles/mine');
    await waitFor(() => expect(screen.getByLabelText('Label')).toHaveValue('Mine'));
    await user.click(screen.getByRole('button', { name: /save profile/i }));
    await waitFor(() => expect(screen.getByText('update boom')).toBeInTheDocument());
  });

  it('without profiles:manage the form is read-only', async () => {
    setAuth(['profiles:read']);
    renderPage('/dashboard/routers/profiles/mine');
    await waitFor(() => expect(screen.getByLabelText('Label')).toBeDisabled());
    expect(screen.queryByRole('button', { name: /save profile/i })).not.toBeInTheDocument();
  });

  it('read-only: the rule controls cannot be changed but stay readable and reachable (RLY-644)', async () => {
    setAuth(['profiles:read']);
    renderPage('/dashboard/routers/profiles/mine');
    await waitFor(() => expect(screen.getByLabelText('Label')).toBeDisabled());
    const locked = screen.getByLabelText('Selector').closest('fieldset')!;
    expect(locked).toBeDisabled();
    expect(locked).not.toHaveAttribute('inert');
  });

  it('without profiles:read shows the permission gate', async () => {
    setAuth([]);
    renderPage('/dashboard/routers/profiles/mine');
    expect(screen.getByText(/don't have permission to view profiles/i)).toBeInTheDocument();
    expect(mockGetProfiles).not.toHaveBeenCalled();
  });

  it('back button returns to the list', async () => {
    const user = userEvent.setup();
    renderPage('/dashboard/routers/profiles/mine');
    await waitFor(() => expect(screen.getByLabelText('Label')).toHaveValue('Mine'));
    await user.click(screen.getByRole('button', { name: /back to profiles/i }));
    expect(mockNavigate).toHaveBeenCalledWith(expect.stringMatching(/^\/dashboard\/routers\/profiles\?kind=/));
  });
});

describe('ProfileFormPage — ranking algorithm', () => {
  it('loads the stored value and omits it from the payload when unchanged', async () => {
    mockGetProfiles.mockResolvedValue([{ ...customRouting, rankingAlgorithm: 'alt' }]);
    renderPage('/dashboard/routers/profiles/mine');
    await waitFor(() => expect(screen.getByTestId('ranking')).toHaveTextContent('alt'));
    await userEvent.click(screen.getByRole('button', { name: /save/i }));
    await waitFor(() => expect(mockUpdateProfile).toHaveBeenCalled());
    expect(mockUpdateProfile.mock.calls[0]![1]).not.toHaveProperty('rankingAlgorithm');
  });

  it('sends the new value when changed on edit', async () => {
    renderPage('/dashboard/routers/profiles/mine');
    await waitFor(() => expect(screen.getByTestId('ranking')).toHaveTextContent('default'));
    await userEvent.click(screen.getByRole('button', { name: 'pick-alt' }));
    await userEvent.click(screen.getByRole('button', { name: /save/i }));
    await waitFor(() => expect(mockUpdateProfile).toHaveBeenCalledWith('mine', expect.objectContaining({ rankingAlgorithm: 'alt' })));
  });

  it('sends a non-default pick on create', async () => {
    renderPage('/dashboard/routers/profiles/new');
    await waitFor(() => screen.getByTestId('routing-editor'));
    await userEvent.type(screen.getByLabelText('Label'), 'X');
    await userEvent.click(screen.getByRole('button', { name: 'pick-alt' }));
    await userEvent.click(screen.getByRole('button', { name: /save|create/i }));
    await waitFor(() => expect(mockCreateProfile).toHaveBeenCalledWith(expect.objectContaining({ rankingAlgorithm: 'alt' })));
  });
});

describe('ProfileFormPage — role without model:read (ROUT-899)', () => {
  it.each(['mine', 'sec'])('does not request the model list on the %s profile', async (id) => {
    renderPage(`/dashboard/routers/profiles/${id}`);
    await waitFor(() => expect(screen.getByLabelText('Label')).toBeInTheDocument());
    expect(mockGetModels).not.toHaveBeenCalled();
  });
});

describe('ProfileFormPage — fixed effort per task (ROUT-1252)', () => {
  const fixedSwitch = () => screen.getByRole('switch', { name: /^Fixed effort per task/ });
  it('a new routing profile: enabling call settings preselects it and Create sends it', async () => {
    const user = userEvent.setup();
    renderPage('/dashboard/routers/profiles/new');
    await waitFor(() => expect(screen.getByTestId('routing-editor')).toBeInTheDocument());
    await user.type(screen.getByLabelText('Label'), 'Agent');
    await user.click(screen.getByRole('switch', { name: /enable call configuration/i }));
    expect(fixedSwitch()).toBeChecked();
    await user.click(screen.getByRole('button', { name: /create profile/i }));
    await waitFor(() => expect(mockCreateProfile).toHaveBeenCalled());
    expect((mockCreateProfile.mock.calls[0]![0] as { callConfig: { fixedEffortPerTask?: boolean } }).callConfig.fixedEffortPerTask).toBe(true);
  });
  it('a profile with a saved configuration without the field shows it off; without profiles:manage it is disabled', async () => {
    mockGetProfiles.mockResolvedValue([{ ...customRouting, callConfig: { enabled: true, policies: [{ type: 'tokens', enabled: true }], tiers: { low: { effort: 'low' } } } }]);
    const { unmount } = renderPage('/dashboard/routers/profiles/mine');
    await waitFor(() => expect(fixedSwitch()).not.toBeChecked());
    expect(fixedSwitch()).toBeEnabled();
    unmount();
    setAuth(['profiles:read']);
    renderPage('/dashboard/routers/profiles/mine');
    await waitFor(() => expect(fixedSwitch()).toBeDisabled());
  });
});
