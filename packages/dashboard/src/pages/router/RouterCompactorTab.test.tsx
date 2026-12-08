import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route, Outlet } from 'react-router-dom';
import { RouterCompactorTab } from './RouterCompactorTab';

vi.mock('../../api', () => ({ updateRouter: vi.fn(), getModels: vi.fn(), getRouterCacheSettings: vi.fn() }));
vi.mock('../../AuthContext', () => ({ useAuth: vi.fn() }));

// Plain <select> so onChange fires on selectOptions.
vi.mock('../../components/SearchableSelect', () => ({
  SearchableSelect: ({ options, value, onChange, ariaLabel, disabled }: {
    options: { value: string; label: string }[]; value: string; onChange: (v: string) => void; ariaLabel?: string; disabled?: boolean;
  }) => (
    <select aria-label={ariaLabel} value={value} onChange={e => onChange(e.target.value)} disabled={disabled}>
      <option value="">-</option>
      {options.map(o => <option key={o.value} value={o.value} data-blocked={(o as { blocked?: string }).blocked}>{o.label}</option>)}
    </select>
  ),
}));

import { updateRouter, getModels, getRouterCacheSettings } from '../../api';
import { useAuth } from '../../AuthContext';

const mockUpdate = vi.mocked(updateRouter as (...a: unknown[]) => Promise<unknown>);
const mockGetModels = vi.mocked(getModels as () => Promise<unknown>);
const mockUseAuth = vi.mocked(useAuth);
const mockCacheSettings = vi.mocked(getRouterCacheSettings as (...a: unknown[]) => Promise<unknown>);
const cacheSettings = (...hasPromptCache: (boolean | null)[]) => ({
  inhibitCacheRewrites: true, inhibitCostlierModels: false,
  models: hasPromptCache.map((v, i) => ({ modelId: `m${i}`, hasPromptCache: v })),
});
const setRouter = vi.fn();

const base = { id: 'r1', name: 'Test', kind: 'router', models: [{ modelId: 'openai/gpt-4o' }] };
const defaults = {
  ...base,
  compactor: {
    enabled: true, mode: 'if-needed',
    policies: [
      { id: 'clear-tool-results', enabled: true }, { id: 'condense', enabled: true },
      { id: 'truncate-oldest', enabled: false }, { id: 'llm-summary', enabled: false },
    ],
  },
};
const withCompactor = {
  ...base,
  compactor: {
    enabled: true,
    contextCheck: true,
    mode: 'if-needed',
    targetPercent: 70,
    policies: [
      { id: 'clear-tool-results', enabled: true, keep: 3 },
      { id: 'condense', enabled: true },
      { id: 'llm-summary', enabled: false },
    ],
  },
};

function setAuth(perms: string[]) {
  mockUseAuth.mockReturnValue({ can: (p: string) => perms.includes(p) } as unknown as ReturnType<typeof useAuth>);
}

function renderTab(router: Record<string, unknown>) {
  function Wrapper() { return <Outlet context={{ router, setRouter }} />; }
  return render(
    <MemoryRouter initialEntries={['/dashboard/routers/r1/compactor']}>
      <Routes>
        <Route path="/dashboard/routers/:id" element={<Wrapper />}>
          <Route path="compactor" element={<RouterCompactorTab />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  setAuth(['optimizers:read', 'optimizers:manage', 'router:write', 'model:read']);
  mockGetModels.mockResolvedValue([{ id: 'openai/gpt-4o-mini', name: 'mini', provider: 'openai', endpoint: '', cost: { inputPerMillion: 0, outputPerMillion: 0 }, contextWindow: 128000 }]);
  mockUpdate.mockResolvedValue({ ...withCompactor });
  mockCacheSettings.mockResolvedValue(cacheSettings(false, true));
});
afterEach(() => vi.clearAllMocks());

describe('RouterCompactorTab', () => {
  it('shows a spinner then the stored config', async () => {
    renderTab(withCompactor);
    expect(document.querySelector('.spinner')).toBeTruthy();
    expect(await screen.findByDisplayValue('70')).toBeInTheDocument();
    expect(screen.getByTestId('compactor-policy-clear-tool-results')).toBeInTheDocument();
    expect(screen.getByDisplayValue('3')).toBeInTheDocument();
    expect(screen.getByLabelText('When to compact')).toHaveValue('if-needed');
  });

  it('edits and saves the full config through updateRouter', async () => {
    const user = userEvent.setup();
    renderTab(withCompactor);
    const target = await screen.findByDisplayValue('70');
    await user.clear(target);
    await user.type(target, '60');
    await user.click(screen.getByRole('switch', { name: 'Truncate oldest' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    const [id, payload] = mockUpdate.mock.calls[0] as [string, { compactor: { targetPercent: number; mode: string; policies: { id: string; enabled: boolean }[] } }];
    expect(id).toBe('r1');
    expect(payload.compactor.targetPercent).toBe(60);
    expect(payload.compactor).not.toHaveProperty('allowedClasses');
    expect(payload.compactor.policies.find(p => p.id === 'truncate-oldest')?.enabled).toBe(true);
    expect(payload.compactor.mode).toBe('if-needed');
    expect(payload.compactor.policies.map(p => p.id).sort()).toEqual(['clear-tool-results', 'condense', 'llm-summary', 'truncate-oldest']);
    expect(setRouter).toHaveBeenCalled();
  });

  it('turning it off saves the block with enabled:false, body edits dropped', async () => {
    const user = userEvent.setup();
    renderTab(withCompactor);
    await user.click(await screen.findByRole('switch', { name: /Enable compactor/ }));
    expect(screen.getByText(/The saved configuration is kept/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    expect((mockUpdate.mock.calls[0] as [string, { compactor: unknown }])[1].compactor).toEqual({ ...withCompactor.compactor, enabled: false });
  });

  it('a saved but off block opens off with its values, and switching on saves them enabled', async () => {
    const user = userEvent.setup();
    const offBlock = { ...base, compactor: { ...withCompactor.compactor, enabled: false, targetPercent: 55 } };
    renderTab(offBlock);
    expect(await screen.findByRole('switch', { name: /Enable compactor/ })).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument();
    await user.click(screen.getByRole('switch', { name: /Enable compactor/ }));
    expect(screen.getByDisplayValue('55')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    const payload = (mockUpdate.mock.calls[0] as [string, { compactor: { enabled: boolean; targetPercent: number } }])[1];
    expect(payload.compactor).toMatchObject({ enabled: true, targetPercent: 55 });
  });

  it('no router-level Enable/Turn off buttons: master is the shared Toggle, config sections grouped', async () => {
    renderTab(withCompactor);
    await screen.findByDisplayValue('70');
    expect(screen.queryByRole('button', { name: /Enable compactor|Turn off/ })).toBeNull();
    expect(screen.getByRole('switch', { name: /Enable compactor/ })).toBeChecked();
    for (const s of ['when', 'policies']) expect(screen.getByTestId(`compactor-section-${s}`)).toBeInTheDocument();
    expect(screen.queryByTestId('compactor-section-classes')).toBeNull();
    // policy descriptions and class badge in the row
    expect(screen.getByTestId('compactor-policy-condense')).toHaveTextContent(/Condenses old turns/);
    expect(screen.getByTestId('compactor-policy-llm-summary')).toHaveTextContent('Lossy');
  });

  it('empty state offers Enable and no Save until enabled', async () => {
    const user = userEvent.setup();
    renderTab(base);
    expect(await screen.findByText(/Off: requests are sent as they are/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    await user.click(screen.getByRole('switch', { name: /Enable compactor/ }));
    expect(screen.queryByDisplayValue('80')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    const payload = (mockUpdate.mock.calls[0] as [string, { compactor: { mode: string; targetPercent: number; contextCheck: boolean } }])[1];
    expect(payload.compactor).toMatchObject({ enabled: true, mode: 'if-needed', targetPercent: 80, contextCheck: true });
  });

  it('read-only without optimizers:manage: form disabled, no Save', async () => {
    setAuth(['optimizers:read']);
    renderTab(withCompactor);
    expect(await screen.findByDisplayValue('70')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(screen.getByRole('switch', { name: /Enable compactor/ })).toBeDisabled();
    // Shared sortable list in read-only: order buttons disabled, no remove.
    expect(screen.getByRole('list', { name: 'Policies' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Move item 2 up' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /Remove/ })).toBeNull();
  });

  it('read-only without router:write too', async () => {
    setAuth(['optimizers:read', 'optimizers:manage']);
    renderTab(withCompactor);
    expect(await screen.findByDisplayValue('70')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });

  it('no optimizers:read shows the permission message and loads nothing', () => {
    setAuth([]);
    renderTab(withCompactor);
    expect(screen.getByText(/don't have permission to view the compactor/i)).toBeInTheDocument();
    expect(mockGetModels).not.toHaveBeenCalled();
  });

  it('enabled llm-summary without a model blocks the save', async () => {
    const user = userEvent.setup();
    renderTab(withCompactor);
    await screen.findByDisplayValue('70');
    expect(screen.getByLabelText('Summary model')).toBeDisabled();
    await user.click(screen.getByRole('switch', { name: 'LLM summary' }));
    expect(screen.getByLabelText('Summary model')).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(screen.getAllByText(/Pick a summary model/).length).toBeGreaterThan(0);
    await user.selectOptions(screen.getByLabelText('Summary model'), 'openai/gpt-4o-mini');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    expect((mockUpdate.mock.calls[0] as [string, { compactor: { summaryModelId: string } }])[1].compactor.summaryModelId).toBe('openai/gpt-4o-mini');
  });

  it('essentials in view, the rest in Advanced settings (closed with default values)', async () => {
    const user = userEvent.setup();
    renderTab(defaults);
    await screen.findByRole('switch', { name: /Enable compactor/ });
    expect(screen.getByLabelText('When to compact')).toBeInTheDocument();
    expect(screen.getAllByRole('switch', { name: /Clear tool results|Condense|Truncate oldest|LLM summary/ })).toHaveLength(4);
    expect(screen.getByTestId('compactor-advanced')).toBeInTheDocument();
    expect(screen.queryByLabelText(/^Target/)).toBeNull();
    expect(screen.queryByRole('switch', { name: /^Context check/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Add policy|Remove/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: /Advanced settings/ }));
    expect(screen.getByDisplayValue('80')).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: /^Context check/ })).toBeChecked();
    expect(screen.getByRole('spinbutton', { name: 'Clear tool results' })).toBeInTheDocument();
  });

  it.each([
    ['target', { targetPercent: 70 }],
    ['context check off', { contextCheck: false }],
    ['keep set', { policies: [{ id: 'condense', enabled: true, keep: 2 }] }],
  ])('Advanced settings opens by itself with a custom value: %s', async (_n, patch) => {
    renderTab({ ...defaults, compactor: { ...defaults.compactor, ...patch } });
    expect(await screen.findByRole('switch', { name: /^Context check/ })).toBeInTheDocument();
  });

  it('a stored list missing policies is completed with them switched off', async () => {
    renderTab({ ...defaults, compactor: { enabled: true, mode: 'if-needed', policies: [{ id: 'condense', enabled: true }] } });
    await screen.findByTestId('compactor-policy-condense');
    for (const id of ['clear-tool-results', 'truncate-oldest', 'llm-summary']) {
      expect(screen.getByTestId(`compactor-policy-${id}`)).toBeInTheDocument();
    }
    expect(screen.getByRole('switch', { name: 'Truncate oldest' })).not.toBeChecked();
  });

  it('reorders policies with the shared sortable list and saves the new order', async () => {
    const user = userEvent.setup();
    renderTab(withCompactor);
    await screen.findByDisplayValue('70');
    expect(screen.queryByRole('button', { name: 'Move up' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Move item 1 up' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Move item 1 down' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    const sent = (mockUpdate.mock.calls[0] as [string, { compactor: { policies: { id: string }[] } }])[1].compactor.policies;
    expect(sent.map(p => p.id)).toEqual(['condense', 'clear-tool-results', 'llm-summary', 'truncate-oldest']);
  });

  it('shows the real error when the save fails', async () => {
    const user = userEvent.setup();
    mockUpdate.mockRejectedValue(new Error('boom from api'));
    renderTab(withCompactor);
    await user.click(await screen.findByRole('button', { name: 'Save' }));
    expect(await screen.findByText('boom from api')).toBeInTheDocument();
  });

  it('rejects a target outside 10..100 client-side', async () => {
    const user = userEvent.setup();
    renderTab(withCompactor);
    const target = await screen.findByDisplayValue('70');
    await user.clear(target);
    await user.type(target, '5');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(mockUpdate).not.toHaveBeenCalled();
  });
});

describe('RouterCompactorTab summary model (ROUT-899)', () => {
  const m = (id: string, extra: object = {}) => ({ id, provider: 'openai', ...extra });
  const models = [m('ok'), m('off', { enabled: false }), m('emb', { capabilities: { embedding: true } })];
  const cfg = { ...base, compactor: { ...withCompactor.compactor, summaryModelId: 'off' } };
  const offered = () => Array.from((screen.getByLabelText('Summary model') as HTMLSelectElement).options)
    .slice(1).map(o => (o.dataset['blocked'] ? `${o.value}:${o.dataset['blocked']}` : o.value));

  it('offers routable chat models; the disabled saved one is blocked and saved unchanged, also with the policy off', async () => {
    mockGetModels.mockResolvedValue(models);
    const user = userEvent.setup();
    renderTab(cfg);
    await screen.findByDisplayValue('70');
    expect(screen.getByLabelText('Summary model')).toBeDisabled();
    expect(offered()).toEqual(['ok', 'off:disabled']);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    expect((mockUpdate.mock.calls[0] as [string, { compactor: { summaryModelId: string } }])[1].compactor.summaryModelId).toBe('off');
  });

  it('without model:read the tab renders, with no request', async () => {
    setAuth(['optimizers:read']);
    renderTab(cfg);
    expect(await screen.findByDisplayValue('70')).toBeInTheDocument();
    expect(mockGetModels).not.toHaveBeenCalled();
    expect(offered()).toEqual(['off']);
  });
});

describe('RouterCompactorTab prompt cache hint (ROUT-1069)', () => {
  const at = (mode: string, over: Record<string, unknown> = {}, targetPercent = 70) =>
    ({ ...base, inhibitCacheRewrites: true, compactor: { ...withCompactor.compactor, mode, targetPercent }, ...over });

  it.each([['always', 70, '90%'], ['over-threshold', 95, '95%']])('on a router that inhibits cache rewrites, mode %s says it waits for %s of the window', async (mode, target, shown) => {
    renderTab(at(mode as string, {}, target as number));
    expect(await screen.findByTestId('compactor-cache-hint')).toHaveTextContent(`only over ${shown as string} of the context window`);
  });

  it('is a notice that links the cache settings of the router', async () => {
    renderTab(at('always'));
    expect(await screen.findByTestId('compactor-cache-hint')).toHaveClass('notice-info');
    expect(screen.getByRole('link', { name: 'Router cache settings' })).toHaveAttribute('href', '/dashboard/routers/r1/general#cache-price');
  });

  it('says nothing when no model of the router has prompt cache', async () => {
    mockCacheSettings.mockResolvedValue(cacheSettings(false, false));
    renderTab(at('always'));
    await screen.findByDisplayValue('70');
    await waitFor(() => expect(mockCacheSettings).toHaveBeenCalled());
    await new Promise(r => setTimeout(r, 0));
    expect(screen.queryByTestId('compactor-cache-hint')).toBeNull();
  });

  it('stays when a model is unknown or the read fails (the sentence is conditional)', async () => {
    mockCacheSettings.mockResolvedValue(cacheSettings(false, null));
    renderTab(at('always'));
    expect(await screen.findByTestId('compactor-cache-hint')).toBeInTheDocument();
    cleanup();
    mockCacheSettings.mockRejectedValue(new Error('boom'));
    renderTab(at('always'));
    expect(await screen.findByTestId('compactor-cache-hint')).toBeInTheDocument();
  });

  it('waits for the read before saying anything', async () => {
    mockCacheSettings.mockReturnValue(new Promise(() => {}));
    renderTab(at('always'));
    await screen.findByDisplayValue('70');
    expect(screen.queryByTestId('compactor-cache-hint')).toBeNull();
  });

  it('stays visible to a reader who cannot edit', async () => {
    setAuth(['optimizers:read']);
    renderTab(at('always'));
    expect(await screen.findByTestId('compactor-cache-hint')).toBeInTheDocument();
  });

  it.each([['if-needed', {}], ['never', {}], ['always', { inhibitCacheRewrites: false }]])('says nothing for mode %s %o', async (mode, over) => {
    renderTab(at(mode as string, over as Record<string, unknown>));
    await screen.findByDisplayValue('70');
    expect(screen.queryByTestId('compactor-cache-hint')).toBeNull();
  });
});

describe('RouterCompactorTab summary reserves (ROUT-1042)', () => {
  // targetPercent 70 keeps the advanced settings open, where the reserve list lives.
  const summaryRouter = {
    ...base,
    compactor: {
      enabled: true, mode: 'if-needed', targetPercent: 70,
      summaryModelId: 'openai/gpt-4o-mini',
      summaryFallbackModelIds: ['openai/gpt-4o'],
      policies: [{ id: 'llm-summary', enabled: true }],
    },
  };
  const twoModels = [
    { id: 'openai/gpt-4o-mini', name: 'mini', provider: 'openai', endpoint: '', cost: { inputPerMillion: 0, outputPerMillion: 0 }, contextWindow: 128000 },
    { id: 'anthropic/claude-3-5-haiku', name: 'haiku', provider: 'anthropic', endpoint: '', cost: { inputPerMillion: 0, outputPerMillion: 0 }, contextWindow: 200000 },
  ];

  it('loads the ordered reserves and saves them unchanged', async () => {
    const user = userEvent.setup();
    renderTab(summaryRouter);
    await screen.findByTestId('compactor-summary-reserves');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    const [, payload] = mockUpdate.mock.calls[0] as [string, { compactor: { summaryFallbackModelIds?: string[] } }];
    expect(payload.compactor.summaryFallbackModelIds).toEqual(['openai/gpt-4o']);
  });

  it('adds a reserve from the model list and removes it again', async () => {
    mockGetModels.mockResolvedValue(twoModels);
    const user = userEvent.setup();
    renderTab(summaryRouter);
    const list = await screen.findByTestId('compactor-summary-reserves');
    await user.click(within(list).getByRole('button', { name: /Add fallback model/i }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    const [, added] = mockUpdate.mock.calls[0] as [string, { compactor: { summaryFallbackModelIds?: string[] } }];
    expect(added.compactor.summaryFallbackModelIds).toEqual(['openai/gpt-4o', 'anthropic/claude-3-5-haiku']);
    // Remove both reserves: with every reserve gone the field is dropped from the save.
    await user.click(within(list).getAllByRole('button', { name: /Remove model/i })[0]!);
    await user.click(within(list).getAllByRole('button', { name: /Remove model/i })[0]!);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledTimes(2));
    const [, removed] = mockUpdate.mock.calls[1] as [string, { compactor: Record<string, unknown> }];
    expect(removed.compactor).not.toHaveProperty('summaryFallbackModelIds');
  });

  it('reorders the reserves with the move buttons', async () => {
    mockGetModels.mockResolvedValue(twoModels);
    const user = userEvent.setup();
    renderTab({
      ...base,
      compactor: {
        enabled: true, mode: 'if-needed', targetPercent: 70,
        summaryModelId: 'openai/gpt-4o-mini',
        summaryFallbackModelIds: ['openai/gpt-4o', 'anthropic/claude-3-5-haiku'],
        policies: [{ id: 'llm-summary', enabled: true }],
      },
    });
    const list = await screen.findByTestId('compactor-summary-reserves');
    await user.click(within(list).getByRole('button', { name: 'Move item 1 down' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    const [, payload] = mockUpdate.mock.calls[0] as [string, { compactor: { summaryFallbackModelIds?: string[] } }];
    expect(payload.compactor.summaryFallbackModelIds).toEqual(['anthropic/claude-3-5-haiku', 'openai/gpt-4o']);
  });

  it('stays disabled while the llm-summary policy is off', async () => {
    renderTab({
      ...base,
      compactor: { ...summaryRouter.compactor, policies: [{ id: 'llm-summary', enabled: false }] },
    });
    const list = await screen.findByTestId('compactor-summary-reserves');
    expect(within(list).getByRole('button', { name: /Add fallback model/i })).toBeDisabled();
  });
});
