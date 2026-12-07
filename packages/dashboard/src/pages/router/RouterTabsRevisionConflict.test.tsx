// ROUT-1255: a 409 revision_conflict on the one-step router tabs shows the conflict notice, keeps the form,
// and the reload brings the stored router back (real RouterLayout), after which a save goes through.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { RouterLayout } from './RouterLayout';
import { RouterGeneralTab } from './RouterGeneralTab';
import { RouterOrchestratorTab } from './RouterOrchestratorTab';
import { RouterCallConfigTab } from './RouterCallConfigTab';
import { RouterCompactorTab } from './RouterCompactorTab';
import { RouterRewriteTab } from './RouterRewriteTab';

let perms: string[] = [];
vi.mock('../../AuthContext', () => ({ useAuth: () => ({ can: (p: string) => perms.includes(p) }) }));
vi.mock('../../api', () => ({
  getRouters: vi.fn(), updateRouter: vi.fn(), deleteTraceContent: vi.fn(),
  getNotificationChannels: () => Promise.resolve([]), getProfiles: () => Promise.resolve([]),
  getModels: () => Promise.resolve([{ id: 'openai/gpt-4o', name: '4o', provider: 'openai', endpoint: '', cost: { inputPerMillion: 0, outputPerMillion: 0 }, contextWindow: 128000 }]), getRouterCacheSettings: () => Promise.resolve({ inhibitCacheRewrites: false, inhibitCostlierModels: false, models: [] }),
}));
// useBlocker needs a data router; the guard is not what these tests are about.
vi.mock('../../hooks/useUnsavedChanges', () => ({
  useUnsavedChanges: () => ({ isBlocked: false, proceed: vi.fn(), reset: vi.fn() }),
  UnsavedChangesModal: () => null,
}));
vi.mock('../../components/SearchableSelect', () => ({
  SearchableSelect: ({ options, value, onChange, placeholder, ariaLabel }: {
    options: { value: string; label: string }[]; value: string; onChange: (v: string) => void; placeholder?: string; ariaLabel?: string;
  }) => (
    <select data-testid={`searchable-${placeholder ?? ariaLabel ?? 'select'}`} aria-label={ariaLabel} value={value} onChange={e => onChange(e.target.value)}>
      <option value="">-</option>
      {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  ),
}));

import { getRouters, updateRouter } from '../../api';
const mockGetRouters = vi.mocked(getRouters as () => Promise<unknown>);
const mockUpdate = vi.mocked(updateRouter as (...a: unknown[]) => Promise<unknown>);
const conflict = Object.assign(new Error('Router changed'), { status: 409, code: 'revision_conflict' });

const WRITE = ['router:read', 'router:write', 'optimizers:read', 'optimizers:manage', 'model:read', 'trace:capture'];
const others = [{ id: 'router-a', name: 'Router A', kind: 'router', models: [] }, { id: 'router-b', name: 'Router B', kind: 'router', models: [] }];

function mount(id: string, tab: string) {
  return render(
    <MemoryRouter initialEntries={[`/dashboard/routers/${id}/${tab}`]}>
      <Routes>
        <Route path="/dashboard/routers/:id" element={<RouterLayout />}>
          <Route path="general" element={<RouterGeneralTab />} />
          <Route path="orchestrator" element={<RouterOrchestratorTab />} />
          <Route path="call-config" element={<RouterCallConfigTab />} />
          <Route path="compactor" element={<RouterCompactorTab />} />
          <Route path="rewrite" element={<RouterRewriteTab />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

type Case = {
  tab: string;
  stored: Record<string, unknown>;
  /** What another writer saved meanwhile: the reload must show it. */
  changed: Record<string, unknown>;
  save: RegExp;
  edit: () => Promise<void>;
  /** The edit is still on screen. */
  kept: () => void;
  /** The changed router is on screen. */
  fresh: () => void;
};

const base = { id: 'r1', name: 'Test', kind: 'router', models: [{ modelId: 'openai/gpt-4o' }], revision: 1 };
const compactor = { enabled: true, mode: 'if-needed', targetPercent: 70, policies: [{ id: 'condense', enabled: true }] };
const callCfg = { enabled: true, policies: [{ type: 'tokens', enabled: true }], tiers: { low: { effort: 'low' }, medium: { effort: 'medium' }, high: { effort: 'high' } } };
const sw = (name: RegExp) => screen.getByRole('switch', { name });

const cases: Case[] = [
  {
    tab: 'general', stored: base, changed: { ...base, name: 'Renamed elsewhere', revision: 2 }, save: /Save changes/i,
    edit: async () => { const i = await screen.findByPlaceholderText('My app'); await userEvent.clear(i); await userEvent.type(i, `Mine${n++}`); },
    kept: () => expect(screen.getByPlaceholderText('My app')).toHaveValue('Mine0'),
    fresh: () => expect(screen.getByPlaceholderText('My app')).toHaveValue('Renamed elsewhere'),
  },
  {
    tab: 'orchestrator', stored: { id: 'o1', name: 'Orch', kind: 'orchestrator', models: [], candidates: [], revision: 1 },
    changed: { id: 'o1', name: 'Orch', kind: 'orchestrator', models: [], candidates: [{ routerId: 'router-a' }], revision: 2 }, save: /Save candidates/i,
    edit: async () => {
      await userEvent.click(await screen.findByRole('button', { name: /Add candidate/i }));
      const all = await screen.findAllByTestId('searchable-Select router');
      const last = all[all.length - 1] as HTMLSelectElement;
      const pick = Array.from(last.options).map(o => o.value).filter(v => v).sort().reverse()[0]!;
      await userEvent.selectOptions(last, pick);
    },
    kept: () => expect(screen.getAllByTestId('searchable-Select router')[0]).toHaveValue('router-b'),
    fresh: () => expect(screen.getAllByTestId('searchable-Select router')[0]).toHaveValue('router-a'),
  },
  {
    tab: 'call-config', stored: { ...base, callConfig: callCfg },
    // Stored meanwhile from another screen: automatic tiers with verbosity (no legacy per-level notice).
    changed: { ...base, callConfig: { ...callCfg, tiers: { low: { effort: 'low', verbosity: 'low' }, medium: { effort: 'medium', verbosity: 'medium' }, high: { effort: 'high', verbosity: 'high' } } }, revision: 2 }, save: /save call settings/i,
    edit: async () => { await screen.findByRole('button', { name: /save call settings/i }); fireEvent.click(sw(/^Apply Verbosity/)); },
    kept: () => expect(sw(/^Apply Verbosity/)).toBeChecked(),
    fresh: () => { expect(sw(/^Apply Verbosity/)).toBeChecked(); expect(screen.queryByRole('button', { name: 'Make automatic' })).toBeNull(); },
  },
  {
    tab: 'compactor', stored: { ...base, compactor }, changed: { ...base, compactor: { ...compactor, targetPercent: 55 }, revision: 2 }, save: /^Save$/,
    edit: async () => { const t = await screen.findByLabelText(/^Target/); await userEvent.clear(t); await userEvent.type(t, String(60 + n++)); },
    kept: () => expect(screen.getByLabelText(/^Target/)).toHaveValue(60),
    fresh: () => expect(screen.getByLabelText(/^Target/)).toHaveValue(55),
  },
  {
    tab: 'rewrite', stored: { ...base, rewrite: { enabled: true, modelId: 'openai/gpt-4o' } }, changed: { ...base, rewrite: { enabled: true, modelId: 'openai/gpt-4o', intensity: 'light' }, revision: 2 }, save: /^Save$/,
    edit: async () => {
      if (!screen.queryByRole('combobox', { name: 'Intensity' })) await userEvent.click(within(await screen.findByTestId('rewrite-advanced')).getByRole('button'));
      await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Intensity' }), n++ % 2 ? 'light' : 'strong');
    },
    kept: () => expect(screen.getByRole('combobox', { name: 'Intensity' })).toHaveValue('strong'),
    fresh: () => {
      if (!screen.queryByRole('combobox', { name: 'Intensity' })) fireEvent.click(within(screen.getByTestId('rewrite-advanced')).getByRole('button'));
      expect(screen.getByRole('combobox', { name: 'Intensity' })).toHaveValue('light');
    },
  },
];

let n = 0;
beforeEach(() => {
  mockUpdate.mockReset(); mockGetRouters.mockReset();
  // The server stores the payload and answers with the next revision.
  mockUpdate.mockImplementation((id, body) => Promise.resolve({ ...cases.find(k => k.stored.id === id)!.stored, ...(body as object), id, revision: (body as { revision: number }).revision + 1 }));
  perms = WRITE; n = 0; });
afterEach(cleanup);

describe.each(cases)('$tab tab: revision conflict', c => {
  const id = c.stored.id as string;

  it('409 shows the notice and keeps the form; reload shows the stored router; the next save uses its revision', async () => {
    let current: Record<string, unknown> = c.stored;
    mockGetRouters.mockImplementation(() => Promise.resolve([current, ...others]));
    mockUpdate.mockRejectedValueOnce(conflict);
    mount(id, c.tab);
    await c.edit();
    await userEvent.click(screen.getByRole('button', { name: c.save }));

    expect(await screen.findByTestId('revision-conflict')).toBeInTheDocument();
    expect(document.querySelector('.form-error')).toBeNull();
    c.kept();

    current = c.changed;
    const reads = mockGetRouters.mock.calls.length;
    await userEvent.click(screen.getByRole('button', { name: /reload/i }));
    await waitFor(() => expect(screen.queryByTestId('revision-conflict')).toBeNull());
    expect(mockGetRouters.mock.calls.length).toBeGreaterThan(reads);
    c.fresh();

    await c.edit();
    await userEvent.click(screen.getByRole('button', { name: c.save }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledTimes(2));
    expect(mockUpdate.mock.calls[1]![1]).toMatchObject({ revision: 2 });
    expect(screen.queryByTestId('revision-conflict')).toBeNull();
    expect(document.querySelector('.form-error')).toBeNull();
  });

  it('two saves in a row send the revision each one returned: no false conflict', async () => {
    mockGetRouters.mockResolvedValue([c.stored, ...others]);
    mount(id, c.tab);
    await c.edit();
    await userEvent.click(screen.getByRole('button', { name: c.save }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledTimes(1));
    await c.edit();
    // Some tabs show "Saved!" on the button for a moment after a save.
    await userEvent.click(await screen.findByRole('button', { name: c.save }, { timeout: 4000 }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledTimes(2));
    expect(mockUpdate.mock.calls.map(a => (a[1] as { revision: number }).revision)).toEqual([1, 2]);
    expect(screen.queryByTestId('revision-conflict')).toBeNull();
  });

  it('read only: no save is offered without router:write', async () => {
    perms = ['router:read', 'optimizers:read', 'model:read'];
    mockGetRouters.mockResolvedValue([c.stored, ...others]);
    mount(id, c.tab);
    await screen.findByRole('tab', { name: /general/i }).catch(() => undefined);
    await waitFor(() => expect(mockGetRouters).toHaveBeenCalled());
    await new Promise(r => setTimeout(r, 20));
    const btn = screen.queryByRole('button', { name: c.save }) as HTMLButtonElement | null;
    expect(btn === null || btn.disabled).toBe(true);
  });
});
