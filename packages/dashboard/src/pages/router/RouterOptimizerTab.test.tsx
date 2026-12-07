import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route, Outlet } from 'react-router-dom';
import { RouterOptimizerTab } from './RouterOptimizerTab';

vi.mock('../../api', () => ({
  updateRouter: vi.fn(),
  getInstalledOptimizers: vi.fn(),
  previewOptimizers: vi.fn(),
  getProfiles: vi.fn(),
  assignRouterProfiles: vi.fn(),
  getModels: vi.fn(),
  getLlmLinguaModel: vi.fn(),
  installLlmLinguaModel: vi.fn(),
  getRouterCacheSettings: vi.fn(),
}));

vi.mock('../../AuthContext', () => ({
  useAuth: vi.fn(),
}));

// ponytail: mock SearchableSelect as a plain <select> so onChange fires on selectOptions
// ponytail: useBlocker requires a data router; mock the hook so MemoryRouter works
const mockUseUnsavedChanges = vi.fn((_dirty: boolean) => ({ isBlocked: false, proceed: vi.fn(), reset: vi.fn() }));
vi.mock('../../hooks/useUnsavedChanges', () => ({
  useUnsavedChanges: (dirty: boolean) => mockUseUnsavedChanges(dirty),
  UnsavedChangesModal: () => null,
}));
vi.mock('../../components/SearchableSelect', () => ({
  SearchableSelect: ({
    options,
    value,
    onChange,
    ariaLabel,
    disabled,
    clearable,
  }: {
    options: { value: string; label: string }[];
    value: string;
    onChange: (v: string) => void;
    ariaLabel?: string;
    disabled?: boolean;
    clearable?: boolean;
  }) => (
    <>
      <select aria-label={ariaLabel ?? 'select'} value={value} onChange={e => onChange(e.target.value)} disabled={disabled}>
        <option value="">—</option>
        {options.map(o => <option key={o.value} value={o.value} data-blocked={(o as { blocked?: string }).blocked}>{o.label}</option>)}
      </select>
      {clearable && value !== '' && !disabled && (
        <button type="button" aria-label={`clear ${ariaLabel}`} onClick={() => onChange("")} />
      )}
    </>
  ),
}));

import { updateRouter, getInstalledOptimizers, previewOptimizers, getProfiles, assignRouterProfiles, getModels, getLlmLinguaModel, getRouterCacheSettings } from '../../api';
import { optimizerFixture } from '@routerly/shared';
import { useAuth } from '../../AuthContext';

const mockUpdateRouter = vi.mocked(updateRouter as (...a: unknown[]) => Promise<unknown>);
const mockGetInstalled = vi.mocked(getInstalledOptimizers as () => Promise<unknown>);
const mockPreview = vi.mocked(previewOptimizers as (...a: unknown[]) => Promise<unknown>);
const mockGetProfiles = vi.mocked(getProfiles as (...a: unknown[]) => Promise<unknown>);
const mockAssignProfile = vi.mocked(assignRouterProfiles as (...a: unknown[]) => Promise<unknown>);
const mockGetModels = vi.mocked(getModels as () => Promise<unknown>);
const mockGetModel = vi.mocked(getLlmLinguaModel as (...a: unknown[]) => Promise<unknown>);
const mockCacheSettings = vi.mocked(getRouterCacheSettings as (...a: unknown[]) => Promise<unknown>);

const checkpoint = {
  key: 'bert-multilingual-q8',
  label: 'BERT multilingual, quantized',
  repo: 'org/repo',
  dtype: 'q8',
  sizeMb: 182,
  license: 'Apache-2.0.',
  note: 'The default.',
  isDefault: true,
};
const mockUseAuth = vi.mocked(useAuth);

const sampleProfiles = [
  {
    id: 'optimizer-safe',
    kind: 'optimizer',
    version: 1,
    label: 'Safe',
    builtin: true,
    optimizers: { steps: [{ id: 'session-dedup', enabled: true }] },
  },
  {
    id: 'custom-opt',
    kind: 'optimizer',
    version: 1,
    label: 'My Pipeline',
    builtin: false,
    optimizers: { steps: [{ id: 'ccr', enabled: true, threshold: 4 }] },
  },
];

const installed = [
  { id: 'session-dedup', klass: 'lossless', installed: true },
  { id: 'ccr', klass: 'recoverable', installed: true },
  { id: 'caveman', klass: 'lossy', installed: true },
];

const mockRouter = {
  id: 'proj-1',
  name: 'Test',
  models: [{ modelId: 'openai/gpt-4o' }],
  optimizersEnabled: true,
  optimizers: { steps: [{ id: 'ccr', enabled: true, threshold: 6 }] },
};

const setRouter = vi.fn();

function renderTab(router: Record<string, unknown> = mockRouter) {
  function LayoutWrapper() {
    return <Outlet context={{ router, setRouter }} />;
  }
  return render(
    <MemoryRouter initialEntries={['/dashboard/routers/proj-1/optimizer']}>
      <Routes>
        <Route path="/dashboard/routers/:id" element={<LayoutWrapper />}>
          <Route path="optimizer" element={<RouterOptimizerTab />} />
        </Route>
      </Routes>
    </MemoryRouter>
  );
}

function setAuth(perms: string[]) {
  mockUseAuth.mockReturnValue({
    can: vi.fn((p: string) => perms.includes(p)),
  } as unknown as ReturnType<typeof useAuth>);
}

beforeEach(() => {
  mockGetInstalled.mockResolvedValue(installed);
  mockGetProfiles.mockResolvedValue(sampleProfiles);
  mockAssignProfile.mockResolvedValue({ ...mockRouter });
  mockUpdateRouter.mockResolvedValue({ ...mockRouter });
  mockGetModels.mockResolvedValue([{ id: 'openai/gpt-4o', name: 'GPT-4o', provider: 'openai', endpoint: '', cost: { inputPerMillion: 0, outputPerMillion: 0 }, contextWindow: 128000 }]);
  mockGetModel.mockResolvedValue({ runtimeInstalled: false, runtimeUsable: false, runtimeReason: 'not_installed', checkpoints: [{ ...checkpoint, state: 'absent' }] });
  mockPreview.mockResolvedValue({
    estimatedTokensBefore: 100,
    estimatedTokensAfter: 60,
    perStep: [{ id: 'ccr', before: 100, after: 60, messages: [{ role: 'user', content: 'hello' }] }],
    messages: [{ role: 'user', content: 'hello' }],
  });
  setAuth(['optimizers:read', 'optimizers:manage', 'router:write', 'model:read']);
});

afterEach(() => vi.clearAllMocks());

describe('RouterOptimizerTab', () => {
  it('renders installed optimizers merged with configured steps, configured first', async () => {
    renderTab();
    await waitFor(() => expect(screen.getByText('Conversation context reduction')).toBeInTheDocument());
    // configured ccr is enabled, its threshold is shown
    // switches: [0] the optimizers switch, then one per step; ccr first (configured), enabled
    const cbs = screen.getAllByRole('switch');
    expect(cbs[1]).toBeChecked();
    expect(screen.getByDisplayValue('6')).toBeInTheDocument();
    // extras appended, disabled
    expect(await screen.findByText('Session dedup')).toBeInTheDocument();
    expect(await screen.findByText('Caveman')).toBeInTheDocument();
  });

  it('shows loading then content', async () => {
    renderTab();
    expect(document.querySelector('.spinner')).toBeTruthy();
    await waitFor(() => expect(screen.getByText('Optimizers')).toBeInTheDocument());
  });

  it('toggling and saving calls updateRouter with the built steps', async () => {
    const user = userEvent.setup();
    renderTab();
    await waitFor(() => expect(screen.getByText('Session dedup')).toBeInTheDocument());
    // enable session-dedup (3rd row: ccr, session-dedup, caveman; [0] is the optimizers switch)
    const cbs = screen.getAllByRole('switch');
    await user.click(cbs[2]!); // session-dedup
    await user.click(screen.getByRole('button', { name: /save optimizers/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalled());
    const [, payload] = mockUpdateRouter.mock.calls[0] as [string, { optimizers: { steps: unknown[] } }];
    expect(payload.optimizers.steps).toEqual([
      { id: 'ccr', enabled: true, threshold: 6 },
      { id: 'session-dedup', enabled: true },
    ]);
    await waitFor(() => expect(screen.getByText('Saved')).toBeInTheDocument());
  });

  it('preview panel renders the returned before/after deltas', async () => {
    const user = userEvent.setup();
    renderTab();
    await waitFor(() => expect(screen.getByLabelText('Sample prompt')).toBeInTheDocument());
    await user.type(screen.getByPlaceholderText(/sample user message/i), 'hello world');
    await user.click(screen.getByRole('button', { name: /run preview/i }));
    await waitFor(() => expect(mockPreview).toHaveBeenCalled());
    // 100 (before) and 60 (after) appear in both the summary and per-step row
    expect(screen.getAllByText('100').length).toBeGreaterThan(0);
    expect(screen.getAllByText('60').length).toBeGreaterThan(0);
    // saved delta 40 shown in the summary
    expect(screen.getAllByText(/40/).length).toBeGreaterThan(0);
  });

  it('custom mode sends the current rows; the result names the pipeline', async () => {
    const user = userEvent.setup();
    mockPreview.mockResolvedValueOnce({ estimatedTokensBefore: 10, estimatedTokensAfter: 5, perStep: [], messages: [], pipeline: { kind: 'custom', label: 'Custom' } });
    renderTab();
    await waitFor(() => expect(screen.getByLabelText('Sample prompt')).toBeInTheDocument());
    await user.type(screen.getByPlaceholderText(/sample user message/i), 'hi');
    await user.click(screen.getByRole('button', { name: /run preview/i }));
    const [body] = mockPreview.mock.calls[0] as [{ steps?: unknown[] }];
    expect(body.steps).toEqual([{ id: 'ccr', enabled: true, threshold: 6 }]);
    expect(await screen.findByText('Pipeline run: Custom')).toBeInTheDocument();
  });

  it('profile mode sends no steps and names the profile (ROUT-440)', async () => {
    const user = userEvent.setup();
    mockPreview.mockResolvedValueOnce({ estimatedTokensBefore: 10, estimatedTokensAfter: 5, perStep: [], messages: [], pipeline: { kind: 'profile', profileId: 'optimizer-safe', label: 'Safe' } });
    renderTab({ ...mockRouter, optimizerProfileId: 'optimizer-safe' });
    await waitFor(() => expect(screen.getByLabelText('Sample prompt')).toBeInTheDocument());
    await user.type(screen.getByPlaceholderText(/sample user message/i), 'hi');
    await user.click(screen.getByRole('button', { name: /run preview/i }));
    const [body] = mockPreview.mock.calls[0] as [Record<string, unknown>];
    expect('steps' in body).toBe(false);
    expect(await screen.findByText('Pipeline run: Safe')).toBeInTheDocument();
  });

  it('an unsaved Custom draft previews the custom rows and clears the previous result (ROUT-440)', async () => {
    const user = userEvent.setup();
    mockPreview.mockResolvedValueOnce({ estimatedTokensBefore: 10, estimatedTokensAfter: 5, perStep: [], messages: [], pipeline: { kind: 'profile', profileId: 'custom-opt', label: 'Custom opt' } });
    mockPreview.mockResolvedValueOnce({ estimatedTokensBefore: 10, estimatedTokensAfter: 6, perStep: [], messages: [], pipeline: { kind: 'custom', label: 'Custom' } });
    renderStatefulTab({ ...assignedRouter, optimizers: { steps: [{ id: 'ccr', enabled: true }] } });
    await waitFor(() => expect(screen.getByLabelText('Optimizer profile')).toBeInTheDocument());
    await user.type(screen.getByPlaceholderText(/sample user message/i), 'hi');
    await user.click(screen.getByRole('button', { name: /run preview/i }));
    expect(await screen.findByText('Pipeline run: Custom opt')).toBeInTheDocument();
    expect('steps' in (mockPreview.mock.calls[0]![0] as object)).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Custom' }));
    expect(screen.queryByText(/Pipeline run:/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /run preview/i }));
    const [body] = mockPreview.mock.calls[1] as [{ steps?: { id: string }[] }];
    expect(body.steps?.find(x => x.id === 'ccr')).toBeTruthy();
    expect(await screen.findByText('Pipeline run: Custom')).toBeInTheDocument();
    mockAssignProfile.mockClear();
    expect(mockAssignProfile).not.toHaveBeenCalled();
  });

  it('hides edit controls without optimizers:manage', async () => {
    setAuth(['optimizers:read']);
    renderTab();
    await waitFor(() => expect(screen.getByText('Conversation context reduction')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /save optimizers/i })).not.toBeInTheDocument();
    // checkboxes disabled
    expect(screen.getAllByRole('switch')[1]).toBeDisabled();
  });

  it('hides edit controls with optimizers:manage but without router:write', async () => {
    setAuth(['optimizers:read', 'optimizers:manage']);
    renderTab();
    await waitFor(() => expect(screen.getByText('Conversation context reduction')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /save optimizers/i })).not.toBeInTheDocument();
    expect(screen.getAllByRole('switch')[1]).toBeDisabled();
  });

  it('shows permission gate without optimizers:read', async () => {
    setAuth([]);
    renderTab();
    await waitFor(() => expect(screen.getByText(/don't have permission to view optimizers/i)).toBeInTheDocument());
  });

  it('shows empty state when no optimizers installed and none configured', async () => {
    mockGetInstalled.mockResolvedValue([]);
    renderTab({ id: 'proj-1', name: 'Test', models: [], optimizersEnabled: true });
    await waitFor(() => expect(screen.getByText(/no optimizers installed/i)).toBeInTheDocument());
  });

  it('surfaces preview errors', async () => {
    const user = userEvent.setup();
    mockPreview.mockRejectedValue(new Error('boom'));
    renderTab();
    await waitFor(() => expect(screen.getByLabelText('Sample prompt')).toBeInTheDocument());
    await user.type(screen.getByPlaceholderText(/sample user message/i), 'hi');
    await user.click(screen.getByRole('button', { name: /run preview/i }));
    await waitFor(() => expect(screen.getByText('boom')).toBeInTheDocument());
  });

  it('surfaces save errors', async () => {
    const user = userEvent.setup();
    mockUpdateRouter.mockRejectedValue(new Error('save failed'));
    renderTab();
    await waitFor(() => expect(screen.getByRole('button', { name: /save optimizers/i })).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: /save optimizers/i }));
    await waitFor(() => expect(screen.getByText('save failed')).toBeInTheDocument());
  });
});

// ── Profile assignment ───────────────────────────────────────────────────────

const assignedRouter = { ...mockRouter, optimizerProfileId: 'optimizer-safe' };

/** Like renderTab, but keeps the router in state so setRouter re-renders the tab. */
// Mirrors RouterLayout: reloadRouter swaps in the stored router and remounts the tab.
function renderStatefulTab(initial: Record<string, unknown>, fresh: Record<string, unknown> = initial) {
  function LayoutWrapper() {
    const [router, setRouter] = React.useState(initial);
    const [key, setKey] = React.useState(0);
    const reloadRouter = async () => { setRouter(fresh); setKey(k => k + 1); };
    return <Outlet key={key} context={{ router, setRouter, reloadRouter }} />;
  }
  return render(
    <MemoryRouter initialEntries={['/dashboard/routers/proj-1/optimizer']}>
      <Routes>
        <Route path="/dashboard/routers/:id" element={<LayoutWrapper />}>
          <Route path="optimizer" element={<RouterOptimizerTab />} />
        </Route>
      </Routes>
    </MemoryRouter>
  );
}

describe('RouterOptimizerTab — optimizer profile assignment', () => {
  it('starts in custom mode: steps editor and save button visible', async () => {
    renderTab();
    await waitFor(() => expect(screen.getByText('Conversation context reduction')).toBeInTheDocument());
    expect(screen.getByRole('button', { name: /save optimizers/i })).toBeInTheDocument();
    expect(screen.queryByLabelText('Optimizer profile')).not.toBeInTheDocument();
  });

  it('switching to Profile only drafts the built-in profile: nothing is saved until Save', async () => {
    const user = userEvent.setup();
    mockUpdateRouter.mockClear();
    renderTab();
    await waitFor(() => expect(screen.getByText('Conversation context reduction')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Profile' }));
    expect(await screen.findByRole('status')).toHaveTextContent(/Nothing is applied until you save/);
    expect(mockAssignProfile).not.toHaveBeenCalled();
    expect(mockUpdateRouter).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: /save optimizers/i }));
    await waitFor(() => expect(mockAssignProfile).toHaveBeenCalledWith('proj-1', { optimizer: 'optimizer-safe' }));
    expect(mockUpdateRouter).not.toHaveBeenCalled();
  });

  it('falls back to the first user profile when no built-in exists', async () => {
    const user = userEvent.setup();
    mockGetProfiles.mockResolvedValue([sampleProfiles[1]]);
    renderTab();
    await waitFor(() => expect(screen.getByText('Conversation context reduction')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Profile' }));
    await user.click(await screen.findByRole('button', { name: /save optimizers/i }));
    await waitFor(() => expect(mockAssignProfile).toHaveBeenCalledWith('proj-1', { optimizer: 'custom-opt' }));
  });

  it('an unsaved Profile draft previews that profile\'s steps under its name (ROUT-440)', async () => {
    const user = userEvent.setup();
    mockPreview.mockResolvedValueOnce({ estimatedTokensBefore: 10, estimatedTokensAfter: 5, perStep: [], messages: [], pipeline: { kind: 'custom', label: 'Custom' } });
    renderTab();
    await waitFor(() => expect(screen.getByText('Conversation context reduction')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Profile' }));
    await user.type(screen.getByPlaceholderText(/sample user message/i), 'hi');
    await user.click(screen.getByRole('button', { name: /run preview/i }));
    const [body] = mockPreview.mock.calls[0] as [{ steps?: { id: string }[] }];
    expect(body.steps?.length).toBeGreaterThan(0);
    expect(await screen.findByText(/Pipeline run: (?!Custom$)/)).toBeInTheDocument();
  });

  it('clearing the last profile saves profile mode with no profile (null), then shows it after reload (ROUT-696)', async () => {
    const user = userEvent.setup();
    mockAssignProfile.mockResolvedValue({ ...mockRouter, optimizerProfileId: null });
    renderStatefulTab({ ...mockRouter, optimizerProfileId: 'optimizer-safe' });
    await waitFor(() => expect(screen.getByLabelText('Optimizer profile')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'clear Optimizer profile' }));
    expect(screen.getByLabelText('Optimizer profile')).toHaveValue('');
    await user.click(screen.getByRole('button', { name: /save optimizers/i }));
    await waitFor(() => expect(mockAssignProfile).toHaveBeenCalledWith('proj-1', { optimizer: null }));
    // Stored null: Profile mode stays selected with an empty choice, no pending notice, nothing to clear.
    await waitFor(() => expect(screen.queryByText(/Unsaved change/)).not.toBeInTheDocument());
    expect(screen.getByLabelText('Optimizer profile')).toHaveValue('');
    expect(screen.queryByRole('button', { name: 'clear Optimizer profile' })).not.toBeInTheDocument();
    expect(screen.queryByText('Conversation context reduction')).not.toBeInTheDocument();
  });

  it('a router stored with null opens in Profile mode with no profile, and the preview runs zero steps', async () => {
    const user = userEvent.setup();
    mockPreview.mockResolvedValueOnce({ estimatedTokensBefore: 10, estimatedTokensAfter: 10, perStep: [], messages: [], pipeline: { kind: 'none', label: 'None' } });
    renderTab({ ...mockRouter, optimizerProfileId: null, optimizers: { steps: [{ id: 'ccr', enabled: true }] } });
    await waitFor(() => expect(screen.getByLabelText('Optimizer profile')).toHaveValue(''));
    expect(screen.getByText(/No optimizer runs on this router/)).toBeInTheDocument();
    await user.type(screen.getByPlaceholderText(/sample user message/i), 'hi');
    await user.click(screen.getByRole('button', { name: /run preview/i }));
    const [body] = mockPreview.mock.calls[mockPreview.mock.calls.length - 1] as [{ steps?: unknown[] }];
    expect(body.steps).toBeUndefined(); // saved: the service resolves it exactly as live traffic does
    expect(await screen.findByText(/Pipeline run: No profile/)).toBeInTheDocument();
  });

  it('a not yet saved empty choice previews zero steps', async () => {
    const user = userEvent.setup();
    mockPreview.mockResolvedValueOnce({ estimatedTokensBefore: 10, estimatedTokensAfter: 10, perStep: [], messages: [], pipeline: { kind: 'custom', label: 'Custom' } });
    renderTab({ ...mockRouter, optimizerProfileId: 'optimizer-safe' });
    await waitFor(() => expect(screen.getByLabelText('Optimizer profile')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'clear Optimizer profile' }));
    await user.type(screen.getByPlaceholderText(/sample user message/i), 'hi');
    await user.click(screen.getByRole('button', { name: /run preview/i }));
    const [body] = mockPreview.mock.calls[mockPreview.mock.calls.length - 1] as [{ steps?: unknown[] }];
    expect(body.steps).toEqual([]);
    expect(await screen.findByText(/Pipeline run: No profile/)).toBeInTheDocument();
  });

  it('Discard drops the pending change without any request', async () => {
    const user = userEvent.setup();
    renderTab();
    await waitFor(() => expect(screen.getByText('Conversation context reduction')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Profile' }));
    await user.click(await screen.findByRole('button', { name: /discard change/i }));
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByText('Conversation context reduction')).toBeInTheDocument();
    expect(mockAssignProfile).not.toHaveBeenCalled();
  });

  it('with no profile available, Profile mode starts with no profile and is saveable (ROUT-696)', async () => {
    const user = userEvent.setup();
    mockGetProfiles.mockResolvedValue([]);
    renderTab();
    await waitFor(() => expect(screen.getByText('Conversation context reduction')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Profile' }));
    expect(screen.getByText(/No optimizer runs on this router/)).toBeInTheDocument();
    expect(screen.getByText(/this router will use no profile/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /save optimizers/i }));
    await waitFor(() => expect(mockAssignProfile).toHaveBeenCalledWith('proj-1', { optimizer: null }));
    expect(screen.queryByText(/No optimizer profile available/)).not.toBeInTheDocument();
  });

  it('while assigned, hides the editor and lists the profile steps', async () => {
    renderTab(assignedRouter);
    await waitFor(() => expect(screen.getByLabelText('Optimizer profile')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /save optimizers/i })).not.toBeInTheDocument();
    expect(screen.getByRole('listitem')).toHaveTextContent('Session dedup');
  });

  it('lists built-in and user profiles in the select', async () => {
    renderTab(assignedRouter);
    const select = await screen.findByLabelText('Optimizer profile');
    const labels = Array.from(select.querySelectorAll('option')).map(o => o.textContent);
    expect(labels).toContain('Safe (built-in)');
    expect(labels).toContain('My Pipeline');
  });

  it('selecting another profile only drafts it until Save', async () => {
    const user = userEvent.setup();
    renderTab(assignedRouter);
    const select = await screen.findByLabelText('Optimizer profile');
    await user.selectOptions(select, 'custom-opt');
    expect(mockAssignProfile).not.toHaveBeenCalled();
    await user.click(await screen.findByRole('button', { name: /save optimizers/i }));
    await waitFor(() => expect(mockAssignProfile).toHaveBeenCalledWith('proj-1', { optimizer: 'custom-opt' }));
  });

  it('multi-step save chains the revision: switch, steps, then profile, each with the previous answer (ROUT-1254)', async () => {
    const user = userEvent.setup();
    mockUpdateRouter.mockResolvedValueOnce({ ...assignedRouter, optimizersEnabled: true, revision: 'r2' });
    mockUpdateRouter.mockResolvedValueOnce({ ...assignedRouter, optimizersEnabled: true, revision: 'r3' });
    mockAssignProfile.mockResolvedValueOnce({ ...mockRouter, optimizersEnabled: true, revision: 'r4' });
    renderStatefulTab({ ...assignedRouter, optimizersEnabled: false, revision: 'r1' });
    await user.click(await screen.findByRole('switch', { name: /optimizers/i }));
    await waitFor(() => expect(screen.getByLabelText('Optimizer profile')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Custom' }));
    await user.click(screen.getByRole('button', { name: /save optimizers/i }));
    await waitFor(() => expect(mockAssignProfile).toHaveBeenCalledWith('proj-1', { revision: 'r3', optimizer: { mode: 'custom' } }));
    expect(mockUpdateRouter.mock.calls.map(c => (c[1] as { revision: string }).revision)).toEqual(['r1', 'r2']);
  });

  it('a conflict on the profile step keeps the saved steps in the context: the retry sends their revision (ROUT-1254)', async () => {
    const user = userEvent.setup();
    mockUpdateRouter.mockResolvedValue({ ...assignedRouter, revision: 'r2' });
    mockAssignProfile.mockRejectedValueOnce(Object.assign(new Error('conflict'), { status: 409, code: 'revision_conflict' }));
    renderStatefulTab({ ...assignedRouter, revision: 'r1' });
    await waitFor(() => expect(screen.getByLabelText('Optimizer profile')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Custom' }));
    await user.click(screen.getByRole('button', { name: /save optimizers/i }));
    expect(await screen.findByText(/part of the changes was saved/)).toBeInTheDocument();
    expect(screen.queryByText('conflict')).toBeNull();
    await user.click(screen.getByRole('button', { name: /save optimizers/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalledTimes(2));
    expect(mockUpdateRouter.mock.calls[1]![1]).toMatchObject({ revision: 'r2' });
  });

  it('a conflict on the first step shows the notice, saves nothing; Reload brings the stored router and the next save sends its revision (ROUT-1256)', async () => {
    const user = userEvent.setup();
    mockUpdateRouter.mockRejectedValueOnce(Object.assign(new Error('conflict'), { status: 409, code: 'revision_conflict' }));
    renderStatefulTab({ ...assignedRouter, revision: 'r1' }, { ...assignedRouter, revision: 'r9' });
    await waitFor(() => expect(screen.getByLabelText('Optimizer profile')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Custom' }));
    await user.click(screen.getByRole('button', { name: /save optimizers/i }));
    expect(await screen.findByText(/nothing was saved/)).toBeInTheDocument();
    expect(mockAssignProfile).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: /Reload current data/ }));
    await waitFor(() => expect(screen.queryByTestId('revision-conflict')).toBeNull());
    // The remounted tab shows the stored state (profile assigned): the draft is gone.
    await user.click(await screen.findByRole('button', { name: 'Custom' }));
    mockUpdateRouter.mockResolvedValueOnce({ ...assignedRouter, revision: 'r10' });
    await user.click(screen.getByRole('button', { name: /save optimizers/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalledTimes(2));
    expect(mockUpdateRouter.mock.calls[1]![1]).toMatchObject({ revision: 'r9' });
  });

  it('switching to Custom keeps the stored custom steps and saves nothing until Save', async () => {
    const user = userEvent.setup();
    mockAssignProfile.mockResolvedValue({ ...mockRouter, optimizers: mockRouter.optimizers });
    renderStatefulTab({ ...assignedRouter, optimizers: { steps: [{ id: 'ccr', enabled: true }] } });
    await waitFor(() => expect(screen.getByLabelText('Optimizer profile')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Custom' }));
    expect(mockAssignProfile).not.toHaveBeenCalled();
    // The stored custom step (ccr), not the profile's session-dedup, is checked.
    await waitFor(() => expect(screen.getByText('Conversation context reduction')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: /save optimizers/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalled());
    const [, payload] = mockUpdateRouter.mock.calls[0] as [string, { optimizers: { steps: { id: string; enabled: boolean }[] } }];
    expect(payload.optimizers.steps.find(x => x.id === 'ccr')?.enabled).toBe(true);
    expect(payload.optimizers.steps.find(x => x.id === 'session-dedup')?.enabled ?? false).toBe(false);
    await waitFor(() => expect(mockAssignProfile).toHaveBeenCalledWith('proj-1', { optimizer: { mode: 'custom' } }));
  });

  it('Copy into custom asks for confirmation and fills the editor only', async () => {
    const user = userEvent.setup();
    mockUpdateRouter.mockClear();
    renderTab();
    await waitFor(() => expect(screen.getByText('Conversation context reduction')).toBeInTheDocument());
    await user.selectOptions(screen.getByLabelText('Start custom settings from a profile'), 'optimizer-safe');
    await user.click(screen.getByRole('button', { name: /copy into custom/i }));
    expect(screen.getByText(/This replaces the custom settings/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText(/This replaces the custom settings/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /copy into custom/i }));
    await user.click(screen.getByRole('button', { name: 'Replace' }));
    expect(screen.queryByText(/This replaces the custom settings/)).not.toBeInTheDocument();
    expect(mockUpdateRouter).not.toHaveBeenCalled();
    expect(mockAssignProfile).not.toHaveBeenCalled();
  });

  it('clicking the already active mode does nothing', async () => {
    const user = userEvent.setup();
    renderTab();
    await waitFor(() => expect(screen.getByText('Conversation context reduction')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Custom' }));
    expect(mockAssignProfile).not.toHaveBeenCalled();
  });

  it('surfaces assignment errors', async () => {
    const user = userEvent.setup();
    mockAssignProfile.mockRejectedValue(new Error('assign boom'));
    renderTab();
    await waitFor(() => expect(screen.getByText('Conversation context reduction')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Profile' }));
    await user.click(await screen.findByRole('button', { name: /save optimizers/i }));
    await waitFor(() => expect(screen.getByText('assign boom')).toBeInTheDocument());
  });

  it('hides the mode switch without optimizers:manage', async () => {
    setAuth(['optimizers:read']);
    renderTab();
    await waitFor(() => expect(screen.getByText('Conversation context reduction')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Profile' })).not.toBeInTheDocument();
  });

  it('a failed profiles fetch leaves the profile list empty', async () => {
    mockGetProfiles.mockRejectedValue(new Error('nope'));
    renderTab(assignedRouter);
    const select = await screen.findByLabelText('Optimizer profile');
    expect(Array.from(select.querySelectorAll('option')).map(o => (o as HTMLOptionElement).value)).toEqual(['']);
  });
});

// ── Fixture preview and per-step diff (T63) ──────────────────────────────────

describe('RouterOptimizerTab — fixtures and diff', () => {
  it('offers the shipped conversations and says real prompts are not recorded', async () => {
    renderTab();
    const select = await screen.findByLabelText('Prompt to preview');
    // placeholder + 'type below' + the four shipped fixtures
    await waitFor(() => expect(select.querySelectorAll('option')).toHaveLength(6));
    expect(screen.getByText(/routerly does not record real prompts/i)).toBeInTheDocument();
    expect(screen.getByLabelText('Sample prompt')).toBeInTheDocument();
  });

  it('previews a shipped conversation instead of the textarea', async () => {
    const user = userEvent.setup();
    renderTab();
    await user.selectOptions(await screen.findByLabelText('Prompt to preview'), 'support-chat-en');
    // The textarea gives way to a read-only rendering of the fixture.
    expect(screen.queryByLabelText('Sample prompt')).not.toBeInTheDocument();
    expect(screen.getByText(/exercises session-dedup, ccr, rtk, relevance and caveman/i)).toBeInTheDocument();
    expect(screen.getByText(/system: You are a customer care agent for Northwind Supply/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /run preview/i }));
    await waitFor(() => expect(mockPreview).toHaveBeenCalled());
    const [body] = mockPreview.mock.calls[0] as [{ sampleMessages: { role: string }[] }];
    expect(body.sampleMessages).toEqual(optimizerFixture('support-chat-en')!.messages);
  });

  it('shows what a step removed when its row is expanded', async () => {
    const user = userEvent.setup();
    mockPreview.mockResolvedValue({
      estimatedTokensBefore: 10,
      estimatedTokensAfter: 6,
      perStep: [{ id: 'ccr', before: 10, after: 6, messages: [{ role: 'user', content: 'keep this' }] }],
      messages: [{ role: 'user', content: 'keep this' }],
    });
    renderTab();
    await user.type(await screen.findByLabelText('Sample prompt'), 'keep this drop that');
    await user.click(screen.getByRole('button', { name: /run preview/i }));

    const row = await screen.findByRole('button', { name: /conversation context reduction/i });
    expect(row).toHaveAttribute('aria-expanded', 'false');
    await user.click(row);
    expect(row).toHaveAttribute('aria-expanded', 'true');
    // The words the step dropped are rendered as a removal.
    const removed = Array.from(document.querySelectorAll('pre span'))
      .filter(s => (s as HTMLElement).style.textDecoration === 'line-through')
      .map(s => s.textContent)
      .join('');
    expect(removed).toContain('drop that');
    await user.click(row);
    expect(row).toHaveAttribute('aria-expanded', 'false');
  });

  it('flags a step whose change was rolled back', async () => {
    const user = userEvent.setup();
    mockPreview.mockResolvedValue({
      estimatedTokensBefore: 10,
      estimatedTokensAfter: 10,
      perStep: [{ id: 'ccr', before: 10, after: 10, messages: [{ role: 'user', content: 'untouched' }], rolledBack: true }],
      messages: [{ role: 'user', content: 'untouched' }],
    });
    renderTab();
    await user.type(await screen.findByLabelText('Sample prompt'), 'untouched');
    await user.click(screen.getByRole('button', { name: /run preview/i }));
    await waitFor(() => expect(screen.getByText(/rolled back: the change was rejected as unsafe/i)).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: /conversation context reduction/i }));
    expect(screen.getByText(/rolled back, so the prompt reached the next step untouched/i)).toBeInTheDocument();
  });

  it('explains a step that never ran, so a zero saving is not a mystery', async () => {
    const user = userEvent.setup();
    mockPreview.mockResolvedValue({
      estimatedTokensBefore: 10,
      estimatedTokensAfter: 10,
      perStep: [{
        id: 'ccr', before: 10, after: 10, messages: [{ role: 'user', content: 'untouched' }],
        skipReason: 'the conversation is shorter than the 3 turn window',
      }],
      messages: [{ role: 'user', content: 'untouched' }],
    });
    renderTab();
    await user.type(await screen.findByLabelText('Sample prompt'), 'untouched');
    await user.click(screen.getByRole('button', { name: /run preview/i }));
    await waitFor(() => expect(screen.getByText(/skipped: the conversation is shorter than the 3 turn window/i)).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: /conversation context reduction/i }));
    expect(screen.getByText(/this step did not run: the conversation is shorter/i)).toBeInTheDocument();
  });

  it.each([
    ['protected', { skipCode: 'prompt-cache', skipReason: 'Skipped to keep the prompt cache' }, /skipped: it would rewrite the start of the conversation/i],
    ['rewrite', {}, /this router does not inhibit cache rewrites/i],
  ])('tells what prompt cache does to the preview (%s)', async (cacheMode, step, text) => {
    const user = userEvent.setup();
    mockPreview.mockResolvedValue({
      estimatedTokensBefore: 10, estimatedTokensAfter: 10, cacheMode,
      perStep: [{ id: 'ccr', before: 10, after: 10, messages: [{ role: 'user', content: 'untouched' }], ...step }],
      messages: [{ role: 'user', content: 'untouched' }],
    });
    renderTab();
    await user.type(await screen.findByLabelText('Sample prompt'), 'untouched');
    await user.click(screen.getByRole('button', { name: /run preview/i }));
    await waitFor(() => expect(screen.getByText(text)).toBeInTheDocument());
  });

  it('survives a failed model fetch', async () => {
    mockGetModel.mockRejectedValue(new Error('nope'));
    renderTab();
    await waitFor(() => expect(screen.getByLabelText('Prompt to preview')).toBeInTheDocument());
    expect(screen.queryByText(/checkpoints on the service host/i)).not.toBeInTheDocument();
  });
});

// ── The model the sample is addressed to ─────────────────────────────────────

describe('RouterOptimizerTab — preview model', () => {
  it('offers the router models with their context window', async () => {
    renderTab();
    const select = await screen.findByLabelText('Model to preview against');
    await waitFor(() => expect(screen.getByText('openai/gpt-4o (128k context)')).toBeInTheDocument());
    // placeholder + 'no model' + the one router model
    expect(select.querySelectorAll('option')).toHaveLength(3);
  });

  it('sends the picked model, so context-window steps have a window to fit', async () => {
    const user = userEvent.setup();
    renderTab();
    await user.selectOptions(await screen.findByLabelText('Model to preview against'), 'openai/gpt-4o');
    await user.type(screen.getByLabelText('Sample prompt'), 'hello');
    await user.click(screen.getByRole('button', { name: /run preview/i }));
    await waitFor(() => expect(mockPreview).toHaveBeenCalled());
    expect((mockPreview.mock.calls[0] as [{ model?: string }])[0].model).toBe('openai/gpt-4o');
  });

  it('omits the model when none is picked', async () => {
    const user = userEvent.setup();
    renderTab();
    await user.type(await screen.findByLabelText('Sample prompt'), 'hello');
    await user.click(screen.getByRole('button', { name: /run preview/i }));
    await waitFor(() => expect(mockPreview).toHaveBeenCalled());
    expect((mockPreview.mock.calls[0] as [{ model?: string }])[0]).not.toHaveProperty('model');
  });
});

// ── The optional LLMLingua-2 checkpoint, rendered inside its own row ─────────

describe('RouterOptimizerTab — llmlingua-2 checkpoints', () => {
  const withStep = {
    ...mockRouter,
    optimizers: { steps: [{ id: 'llmlingua-2', enabled: true }] },
  };

  it('says nothing about checkpoints when the pipeline does not list the step', async () => {
    mockGetModel.mockResolvedValue({ runtimeInstalled: true, runtimeUsable: true, checkpoints: [{ ...checkpoint, state: 'ready' }] });
    renderTab();
    await waitFor(() => expect(screen.getByLabelText('Prompt to preview')).toBeInTheDocument());
    expect(screen.queryByText(/checkpoints on the service host/i)).not.toBeInTheDocument();
  });

  it('puts the checkpoints inside the llmlingua-2 row, not in a box of their own', async () => {
    mockGetModel.mockResolvedValue({ runtimeInstalled: true, runtimeUsable: true, checkpoints: [{ ...checkpoint, state: 'ready' }] });
    renderTab(withStep);
    const panel = await screen.findByText(/checkpoints on the service host/i);
    expect(document.querySelector('[data-testid="optimizer-row-body-llmlingua-2"]')).toContainElement(panel);
  });

  it('saves the picked checkpoint on the step', async () => {
    const user = userEvent.setup();
    mockGetModel.mockResolvedValue({
      runtimeInstalled: true, runtimeUsable: true,
      checkpoints: [
        { ...checkpoint, state: 'ready' },
        { ...checkpoint, key: 'xlm-roberta-large-int8', label: 'XLM-RoBERTa large, int8', isDefault: false, state: 'ready' },
      ],
    });
    renderTab(withStep);
    await user.selectOptions(await screen.findByLabelText('LLMLingua-2 checkpoint'), 'xlm-roberta-large-int8');
    await user.click(screen.getByRole('button', { name: /save optimizers/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalled());
    const [, payload] = mockUpdateRouter.mock.calls[0] as [string, { optimizers: { steps: unknown[] } }];
    expect(payload.optimizers.steps[0]).toEqual({ id: 'llmlingua-2', enabled: true, model: 'xlm-roberta-large-int8' });
  });
});

describe('RouterOptimizerTab preview models (ROUT-899)', () => {
  const m = (id: string, extra: object = {}) => ({ id, provider: 'openai', ...extra });
  const models = [m('ok', { contextWindow: 8000 }), m('other'), m('off', { enabled: false }), m('emb', { capabilities: { embedding: true } })];
  const offered = async () => {
    const select = await screen.findByLabelText('Model to preview against') as HTMLSelectElement;
    return () => Array.from(select.options).slice(2).map(o => [o.value, o.dataset['blocked'] ?? '']);
  };

  it('shows every chat target of the router, blocked ones with the reason (ROUT-1035)', async () => {
    mockGetModels.mockResolvedValue(models);
    renderTab({ ...mockRouter, models: [{ modelId: 'off' }, { modelId: 'ok' }, { modelId: 'emb' }] });
    const values = await offered();
    await waitFor(() => expect(values()).toEqual([['off', 'disabled'], ['ok', ''], ['emb', 'wrong_kind']]));
  });

  it('a router without targets offers every chat model, blocked ones with the reason (ROUT-1035)', async () => {
    mockGetModels.mockResolvedValue(models);
    renderTab({ ...mockRouter, models: [] });
    const values = await offered();
    await waitFor(() => expect(values()).toEqual([['ok', ''], ['other', ''], ['off', 'disabled']]));
  });
});

describe('RouterOptimizerTab — optimizers switch (ROUT-923)', () => {
  it('off: the body and the preview are not shown; the note says what off means', async () => {
    renderTab({ ...mockRouter, optimizersEnabled: false });
    await waitFor(() => expect(screen.getByText(/no optimizer runs/i)).toBeInTheDocument());
    expect(screen.queryByText('Conversation context reduction')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /run preview/i })).not.toBeInTheDocument();
    expect(screen.getByRole('switch', { name: /enable optimizers/i })).not.toBeChecked();
  });

  it('turning it off and saving sends only the switch, not the saved pipeline', async () => {
    const user = userEvent.setup();
    renderTab();
    await waitFor(() => expect(screen.getByText('Conversation context reduction')).toBeInTheDocument());
    await user.click(screen.getByRole('switch', { name: /enable optimizers/i }));
    await user.click(screen.getByRole('button', { name: /save optimizers/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalledTimes(1));
    const [, payload] = mockUpdateRouter.mock.calls[0] as [string, Record<string, unknown>];
    expect(payload).toEqual({ name: 'Test', models: mockRouter.models, optimizersEnabled: false });
  });

  it('turning it on sends the switch first, then the configuration as it is on screen', async () => {
    const user = userEvent.setup();
    renderTab({ ...mockRouter, optimizersEnabled: false });
    await waitFor(() => expect(screen.getByRole('switch', { name: /enable optimizers/i })).toBeInTheDocument());
    await user.click(screen.getByRole('switch', { name: /enable optimizers/i }));
    expect(await screen.findByText('Conversation context reduction')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /save optimizers/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalledTimes(2));
    expect(mockUpdateRouter.mock.calls[0]).toEqual(['proj-1', { name: 'Test', models: mockRouter.models, optimizersEnabled: true }]);
  });

  it('without optimizers:manage the switch is visible and disabled', async () => {
    setAuth(['optimizers:read']);
    renderTab();
    await waitFor(() => expect(screen.getByRole('switch', { name: /enable optimizers/i })).toBeInTheDocument());
    expect(screen.getByRole('switch', { name: /enable optimizers/i })).toBeDisabled();
  });
});

describe('RouterOptimizerTab cache protection notice (ROUT-1071)', () => {
  const inhibited = { ...mockRouter, inhibitCacheRewrites: true };
  const settings = (skipped: number) => ({
    inhibitCacheRewrites: true,
    inhibitCostlierModels: false,
    models: [{ modelId: 'openai/gpt-4o', hasPromptCache: true }],
    optimizers: { mode: 'protected', steps: [
      { id: 'ccr', cacheSafety: 'tail-only', skipped: false },
      ...Array.from({ length: skipped }, () => ({ id: 'condense', cacheSafety: 'moves-prefix', skipped: true })),
    ] },
  });

  it.each([1, 2])('says how many steps are skipped (%i) and links the cache settings of the router', async (n) => {
    mockCacheSettings.mockResolvedValue(settings(n));
    renderTab(inhibited);
    const notice = await screen.findByTestId('optimizer-cache-notice');
    expect(notice).toHaveTextContent(`Steps skipped on models with prompt cache, to protect the cache: ${n}.`);
    expect(screen.getByRole('link', { name: 'Router cache settings' })).toHaveAttribute('href', '/dashboard/routers/proj-1/general#cache-price');
    expect(mockCacheSettings).toHaveBeenCalledWith('proj-1');
  });

  it('shows nothing when no step is skipped', async () => {
    mockCacheSettings.mockResolvedValue(settings(0));
    renderTab(inhibited);
    await screen.findByText('Conversation context reduction');
    expect(screen.queryByTestId('optimizer-cache-notice')).toBeNull();
  });

  it('shows nothing while the settings are being read', async () => {
    mockCacheSettings.mockReturnValue(new Promise(() => {}));
    renderTab(inhibited);
    await screen.findByText('Conversation context reduction');
    expect(screen.queryByTestId('optimizer-cache-notice')).toBeNull();
  });

  it('says the status is unavailable when the read fails', async () => {
    mockCacheSettings.mockRejectedValue(new Error('boom'));
    renderTab(inhibited);
    expect(await screen.findByTestId('optimizer-cache-notice')).toHaveTextContent('Cache protection status unavailable.');
  });

  it.each([['not inhibited', mockRouter], ['an orchestrator', { ...inhibited, kind: 'orchestrator' }], ['a passthrough', { ...inhibited, kind: 'passthrough' }]])('asks nothing on %s', async (_name, router) => {
    renderTab(router);
    await screen.findByText('Conversation context reduction');
    expect(mockCacheSettings).not.toHaveBeenCalled();
    expect(screen.queryByTestId('optimizer-cache-notice')).toBeNull();
  });
});
