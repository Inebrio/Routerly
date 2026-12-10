import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useState } from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route, Outlet } from 'react-router-dom';
import { RouterGeneralTab } from './RouterGeneralTab';

vi.mock('../../api', () => ({
  createRouter: vi.fn(),
  updateRouter: vi.fn(),
  getSettings: vi.fn(),
  getNotificationChannels: vi.fn(),
  getModels: vi.fn(),
}));

vi.mock('../../AuthContext', () => ({ useAuth: vi.fn() }));

// ponytail: mock useUnsavedChanges — blocker not needed in unit tests
vi.mock('../../hooks/useUnsavedChanges', () => ({
  useUnsavedChanges: vi.fn(() => ({ isBlocked: false, proceed: vi.fn(), reset: vi.fn() })),
  UnsavedChangesModal: ({ onConfirm, onCancel }: { onConfirm: () => void; onCancel: () => void }) => (
    <div data-testid="unsaved-modal">
      <button onClick={onConfirm}>Leave anyway</button>
      <button onClick={onCancel}>Stay</button>
    </div>
  ),
}));

import { createRouter, updateRouter, getSettings, getNotificationChannels, getModels } from '../../api';
const mockGetModels = vi.mocked(getModels as () => Promise<unknown>);
const mockGetChannels = vi.mocked(getNotificationChannels as () => Promise<unknown>);
import { useUnsavedChanges } from '../../hooks/useUnsavedChanges';
import { useAuth } from '../../AuthContext';

// Advanced settings of the tab, scoped by test id: the auxiliary requests section has a fold of its own.
const generalAdvanced = () => within(screen.getByTestId('advanced-settings')).getByRole('button', { name: /Advanced settings/i });
const findGeneralAdvanced = async () => within(await screen.findByTestId('advanced-settings')).getByRole('button', { name: /Advanced settings/i });
const mockUseAuth = vi.mocked(useAuth);
const allow = (...perms: string[]) =>
  mockUseAuth.mockReturnValue({ can: (p: string) => perms.includes(p) } as unknown as ReturnType<typeof useAuth>);

const mockCreateRouter = vi.mocked(createRouter as (...a: unknown[]) => Promise<unknown>);
const mockUpdateRouter = vi.mocked(updateRouter as (...a: unknown[]) => Promise<unknown>);
const mockGetSettings = vi.mocked(getSettings as () => Promise<unknown>);
const mockUseUnsavedChanges = vi.mocked(useUnsavedChanges);

const mockRouter = {
  id: 'proj-1',
  revision: 'r1',
  name: 'Test Router',
  models: [{ modelId: 'openai/gpt-4o' }],
  tokens: [],
  timeoutMs: 5000,
  routingModelId: 'openai/gpt-4o',
};

function renderTab(router: Record<string, unknown> | null = mockRouter, hash = '') {
  const setRouter = vi.fn();
  function LayoutWrapper() {
    return <Outlet context={{ router, setRouter }} />;
  }
  return {
    setRouter,
    ...render(
      <MemoryRouter initialEntries={[`/dashboard/routers/${router ? 'proj-1' : 'new'}/general${hash}`]}>
        <Routes>
          <Route path="/dashboard/routers/:id" element={<LayoutWrapper />}>
            <Route path="general" element={<RouterGeneralTab />} />
          </Route>
          <Route path="/dashboard/routers/new" element={<LayoutWrapper />}>
            <Route path="" element={<RouterGeneralTab />} />
          </Route>
        </Routes>
      </MemoryRouter>
    ),
  };
}

beforeEach(() => {
  mockGetSettings.mockResolvedValue({ publicUrl: 'https://api.example.com', port: 3000 });
  // The service answers with the stored router and a new revision: echo what was sent on top of the fixture.
  mockUpdateRouter.mockImplementation(async (_id, body) => ({ ...mockRouter, ...(body as object), revision: 'r-next' }));
  mockGetChannels.mockRejectedValue(new Error('403'));
  allow('notification:write', 'settings:read', 'router:write', 'trace:capture');
  mockCreateRouter.mockResolvedValue({ id: 'proj-new', name: 'New', models: [], token: 'sk-rt-abc123' });
  mockUseUnsavedChanges.mockReturnValue({ isBlocked: false, proceed: vi.fn(), reset: vi.fn() });
});

afterEach(() => vi.clearAllMocks());

// ── Edit mode ────────────────────────────────────────────────────────────────

describe('RouterGeneralTab — edit mode render', () => {
  it('shows Save changes button when editing', async () => {
    renderTab();
    await waitFor(() => expect(screen.getByRole('button', { name: /Save changes/i })).toBeTruthy());
  });

  it('pre-fills name input from router', async () => {
    renderTab();
    await waitFor(() => {
      const input = screen.getByPlaceholderText('My app') as HTMLInputElement;
      expect(input.value).toBe('Test Router');
    });
  });

  it('Save changes disabled when form is clean', async () => {
    renderTab();
    await waitFor(() => {
      const btn = screen.getByRole('button', { name: /Save changes/i }) as HTMLButtonElement;
      expect(btn.disabled).toBe(true);
    });
  });

  it('Save changes enabled when name is changed', async () => {
    renderTab();
    await waitFor(() => screen.getByPlaceholderText('My app'));
    const input = screen.getByPlaceholderText('My app');
    await userEvent.clear(input);
    await userEvent.type(input, 'New Name');
    const btn = screen.getByRole('button', { name: /Save changes/i }) as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
  });

  it('does not hold the How to connect section (own tab, ROUT-840)', async () => {
    renderTab();
    await waitFor(() => screen.getByPlaceholderText('My app'));
    expect(screen.queryByText('How to connect')).toBeNull();
    expect(mockGetSettings).not.toHaveBeenCalled();
  });

  it('is read-only without router:write: inputs disabled, no Save button', async () => {
    allow('settings:read');
    renderTab();
    const name = await screen.findByDisplayValue('Test Router');
    expect(name.closest('fieldset')?.disabled).toBe(true);
    expect(screen.queryByRole('button', { name: /Save changes/i })).toBeNull();
  });

  it('calls updateRouter on save and updates form', async () => {
    renderTab();
    await waitFor(() => screen.getByPlaceholderText('My app'));
    const input = screen.getByPlaceholderText('My app');
    await userEvent.clear(input);
    await userEvent.type(input, 'Updated Name');
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalledWith('proj-1', expect.objectContaining({ name: 'Updated Name' })));
  });

  it('keeps per-model routing prompts when saving (ROUT-294)', async () => {
    renderTab({ ...mockRouter, models: [{ modelId: 'openai/gpt-4o', prompt: 'hard tasks' }, { modelId: 'openai/gpt-4o-mini' }] });
    await waitFor(() => screen.getByPlaceholderText('My app'));
    await userEvent.type(screen.getByPlaceholderText('My app'), '2');
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalledWith('proj-1', expect.objectContaining({
      models: [{ modelId: 'openai/gpt-4o', prompt: 'hard tasks' }, { modelId: 'openai/gpt-4o-mini' }],
    })));
  });

  it('shows error on updateRouter failure', async () => {
    mockUpdateRouter.mockRejectedValueOnce(new Error('Server error'));
    renderTab();
    await waitFor(() => screen.getByPlaceholderText('My app'));
    await userEvent.clear(screen.getByPlaceholderText('My app'));
    await userEvent.type(screen.getByPlaceholderText('My app'), 'Changed');
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => expect(screen.getByText('Server error')).toBeTruthy());
  });

  it('shows generic error when non-Error thrown on save', async () => {
    mockUpdateRouter.mockRejectedValueOnce('string error');
    renderTab();
    await waitFor(() => screen.getByPlaceholderText('My app'));
    await userEvent.clear(screen.getByPlaceholderText('My app'));
    await userEvent.type(screen.getByPlaceholderText('My app'), 'Changed');
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => expect(screen.getByText('Error saving router')).toBeTruthy());
  });

  it('includes payload with routingModelId when present', async () => {
    renderTab();
    await waitFor(() => screen.getByPlaceholderText('My app'));
    await userEvent.clear(screen.getByPlaceholderText('My app'));
    await userEvent.type(screen.getByPlaceholderText('My app'), 'New');
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalledWith(
      'proj-1',
      expect.objectContaining({ routingModelId: 'openai/gpt-4o' })
    ));
  });

  it('omits routingModelId when not set on router', async () => {
    const proj = { ...mockRouter, routingModelId: undefined };
    renderTab(proj as never);
    await waitFor(() => screen.getByPlaceholderText('My app'));
    await userEvent.clear(screen.getByPlaceholderText('My app'));
    await userEvent.type(screen.getByPlaceholderText('My app'), 'Changed');
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalled());
    const [, payload] = mockUpdateRouter.mock.calls[0]!;
    expect(payload).not.toHaveProperty('routingModelId');
  });
});

describe('RouterGeneralTab — Advanced settings toggle', () => {
  it('advanced settings hidden by default', async () => {
    renderTab();
    await waitFor(() => generalAdvanced());
    expect(screen.queryByText('TTFT timeout (ms)')).toBeNull();
  });

  it('shows TTFT timeout input after clicking Advanced settings', async () => {
    renderTab();
    await waitFor(() => generalAdvanced());
    await userEvent.click(generalAdvanced());
    await waitFor(() => expect(screen.queryByText('TTFT timeout (ms)')).not.toBeNull());
  });

  it('shows the local-provider timeout warning only for ollama models with low timeout', async () => {
    renderTab({ ...mockRouter, timeoutMs: 2000, models: [{ modelId: 'ollama/llama3' }] });
    await waitFor(() => generalAdvanced());
    await userEvent.click(generalAdvanced());
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('30000'));
  });

  it('no timeout warning for cloud models', async () => {
    renderTab({ ...mockRouter, timeoutMs: 2000 });
    await waitFor(() => generalAdvanced());
    await userEvent.click(generalAdvanced());
    await waitFor(() => screen.getByText('TTFT timeout (ms)'));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('clicking Advanced settings again hides the section', async () => {
    renderTab();
    await waitFor(() => generalAdvanced());
    await userEvent.click(generalAdvanced());
    await waitFor(() => expect(screen.queryByText('TTFT timeout (ms)')).not.toBeNull());
    await userEvent.click(generalAdvanced());
    await waitFor(() => expect(screen.queryByText('TTFT timeout (ms)')).toBeNull());
  });

  it('saves the trace content opt-in', async () => {
    renderTab();
    await waitFor(() => generalAdvanced());
    await userEvent.click(generalAdvanced());
    const checkbox = await screen.findByLabelText(/Capture prompts and answers/i);
    expect((checkbox as HTMLInputElement).checked).toBe(false);
    await userEvent.click(checkbox);
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalledWith('proj-1', expect.objectContaining({ traceContent: true })));
  });

  it('saves the moderation fallback toggle and pre-fills it from the router', async () => {
    renderTab();
    await waitFor(() => generalAdvanced());
    await userEvent.click(generalAdvanced());
    const checkbox = await screen.findByRole('switch', { name: /Switch model on moderation refusal/i }); // shared Toggle
    expect((checkbox as HTMLInputElement).checked).toBe(false);
    await userEvent.click(checkbox);
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalledWith('proj-1', expect.objectContaining({ moderationFallback: true })));
  });

  it('saves the quota last resort toggle from the main section, not the advanced fold (ROUT-1059)', async () => {
    renderTab();
    const sw = await screen.findByRole('switch', { name: /Send quota-based models last/i });
    expect((sw as HTMLInputElement).checked).toBe(false);
    await userEvent.click(sw);
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalledWith('proj-1', expect.objectContaining({ quotaLastResort: true })));
  });

  it('saving the tab sends no quota token alert, so the saved one is kept (ROUT-1062)', async () => {
    const stored = { ...mockRouter, quotaConsumptionAlert: { tokensPerHour: 500, enabled: true } };
    mockUpdateRouter.mockImplementation(async (_id, body) => ({ ...stored, ...(body as object), revision: 'r-next' }));
    const { setRouter } = renderTab(stored);
    await userEvent.click(await screen.findByRole('switch', { name: /Send quota-based models last/i }));
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalled());
    const calls = mockUpdateRouter.mock.calls;
    expect(calls[calls.length - 1]![1]).not.toHaveProperty('quotaConsumptionAlert');
    await waitFor(() => expect(setRouter).toHaveBeenCalledWith(expect.objectContaining({ quotaConsumptionAlert: { tokensPerHour: 500, enabled: true } })));
  });

  // Opens Advanced settings only when closed: a switched-on alert without threshold opens it by itself (ROUT-1276).
  const alertsFold = findGeneralAdvanced;
  const openAdvanced = async () => {
    const b = await alertsFold();
    if (b.getAttribute('aria-expanded') !== 'true') await userEvent.click(b);
  };
  const lastPayload = () => mockUpdateRouter.mock.calls[mockUpdateRouter.mock.calls.length - 1]![1] as Record<string, unknown>;

  it('turns the quota token alert on with a threshold, in Advanced settings (ROUT-1062)', async () => {
    renderTab();
    await openAdvanced();
    const sw = screen.getByRole('switch', { name: /Quota token alert/i });
    expect((sw as HTMLInputElement).checked).toBe(false);
    await userEvent.click(sw);
    await userEvent.type(screen.getByLabelText('Tokens per hour'), '250000');
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalled());
    expect(lastPayload().quotaConsumptionAlert).toEqual({ tokensPerHour: 250000, enabled: true });
  });

  it('refuses to turn the alert on without a valid threshold, nothing saved (ROUT-1062)', async () => {
    renderTab();
    await openAdvanced();
    await userEvent.click(screen.getByRole('switch', { name: /Quota token alert/i }));
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    expect(await screen.findByText('Enter a whole number of tokens per hour, at least 1.')).toBeInTheDocument();
    expect(mockUpdateRouter).not.toHaveBeenCalled();
  });

  it('names the threshold field and puts the refusal under it; Advanced settings reopens on a new save (ROUT-1064)', async () => {
    renderTab();
    await openAdvanced();
    expect(screen.getByText('Tokens per hour', { selector: 'label' })).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Tokens per hour'), '0');
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    const field = screen.getByLabelText('Tokens per hour');
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(field).toHaveAccessibleDescription('Enter a whole number of tokens per hour, at least 1.');
    expect(screen.getAllByText('Enter a whole number of tokens per hour, at least 1.')).toHaveLength(1);
    // A value that is not a threshold is refused also with the alert off: the saved alert is never dropped by it.
    expect(mockUpdateRouter).not.toHaveBeenCalled();
    await userEvent.click(await alertsFold());
    expect(screen.queryByLabelText('Tokens per hour')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    expect(await screen.findByLabelText('Tokens per hour')).toHaveAttribute('aria-invalid', 'true');
    await userEvent.type(screen.getByLabelText('Tokens per hour'), '1');
    expect(screen.getByLabelText('Tokens per hour')).not.toHaveAttribute('aria-invalid');
  });

  it('pre-fills the saved alert; switching it off keeps the threshold, clearing it removes the alert (ROUT-1062)', async () => {
    const { setRouter } = renderTab({ ...mockRouter, quotaConsumptionAlert: { tokensPerHour: 500, enabled: true } });
    await openAdvanced();
    const sw = screen.getByRole('switch', { name: /Quota token alert/i });
    expect((sw as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText('Tokens per hour') as HTMLInputElement).value).toBe('500');
    await userEvent.click(sw);
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalled());
    expect(lastPayload().quotaConsumptionAlert).toEqual({ tokensPerHour: 500, enabled: false });
    await waitFor(() => expect(setRouter).toHaveBeenCalledWith(expect.objectContaining({ quotaConsumptionAlert: { tokensPerHour: 500, enabled: false } })));
    mockUpdateRouter.mockClear();
    await userEvent.clear(screen.getByLabelText('Tokens per hour'));
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalled());
    expect(lastPayload().quotaConsumptionAlert).toBeNull();
  });

  it('shows the alert read-only without router:write (ROUT-1062)', async () => {
    allow('notification:write');
    renderTab({ ...mockRouter, quotaConsumptionAlert: { tokensPerHour: 500, enabled: true } });
    await openAdvanced();
    expect(screen.getByRole('switch', { name: /Quota token alert/i })).toBeDisabled();
    expect(screen.getByLabelText('Tokens per hour')).toBeDisabled();
    // Every switch of the tab reads as locked, the ones in Advanced settings included (ROUT-1064).
    for (const sw of screen.getAllByRole('switch')) expect(sw).toBeDisabled();
    expect(screen.getByRole('switch', { name: /Priority router for the quota/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Save changes/i })).toBeNull();
  });

  it('has no quota token alert on a passthrough router (ROUT-1062)', async () => {
    renderTab({ ...mockRouter, kind: 'passthrough' });
    await userEvent.click(await findGeneralAdvanced());
    expect(screen.queryByRole('switch', { name: /Quota token alert/i })).toBeNull();
    expect(screen.queryByTestId('usage-alerts')).toBeNull();
  });

  // ROUT-1276: the two 60-minute alerts of ROUT-1138, saved as `usageAlerts` (the API/CLI/MCP shape).
  it('shows the three alert switches in view, thresholds folded', async () => {
    renderTab();
    const section = await screen.findByTestId('usage-alerts');
    expect(within(section).getAllByRole('switch')).toHaveLength(3);
    expect(screen.queryByLabelText('Quota tokens per 60 minutes')).toBeNull();
  });

  it('turns both 60-minute alerts on with thresholds and sends usageAlerts', async () => {
    renderTab();
    await userEvent.click(await screen.findByRole('switch', { name: /Quota tokens in the last 60 minutes/i }));
    await userEvent.click(screen.getByRole('switch', { name: /Cache writes per message/i }));
    // A switched-on alert with no threshold opens the fold by itself.
    await userEvent.type(await screen.findByLabelText('Quota tokens per 60 minutes'), '400000');
    await userEvent.type(screen.getByLabelText('Cache write tokens per message'), '3000');
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalled());
    expect(lastPayload().usageAlerts).toEqual({ quotaRate: { enabled: true, maxTokensPerHour: 400000 }, cacheWrites: { enabled: true, maxTokensPerMessage: 3000 } });
    expect(lastPayload()).not.toHaveProperty('quotaConsumptionAlert');
  });

  it('refuses a switched-on alert without threshold: error under that field, nothing saved', async () => {
    renderTab();
    await userEvent.click(await screen.findByRole('switch', { name: /Cache writes per message/i }));
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    const field = await screen.findByLabelText('Cache write tokens per message');
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(field).toHaveAccessibleDescription('Enter a whole number of tokens per message, at least 1.');
    expect(screen.getByLabelText('Quota tokens per 60 minutes')).not.toHaveAttribute('aria-invalid');
    expect(mockUpdateRouter).not.toHaveBeenCalled();
  });

  it('pre-fills saved alerts; off keeps the threshold; clearing all removes them; untouched is not sent', async () => {
    const stored = { ...mockRouter, usageAlerts: { quotaRate: { enabled: true, maxTokensPerHour: 900 } } };
    renderTab(stored);
    expect((await screen.findByRole('switch', { name: /Quota tokens in the last 60 minutes/i }) as HTMLInputElement).checked).toBe(true);
    await userEvent.click(screen.getByRole('switch', { name: /Send quota-based models last/i }));
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalled());
    expect(lastPayload()).not.toHaveProperty('usageAlerts');
    mockUpdateRouter.mockClear();
    await userEvent.click(screen.getByRole('switch', { name: /Quota tokens in the last 60 minutes/i }));
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalled());
    expect(lastPayload().usageAlerts).toEqual({ quotaRate: { enabled: false, maxTokensPerHour: 900 } });
    mockUpdateRouter.mockClear();
    await openAdvanced();
    await userEvent.clear(screen.getByLabelText('Quota tokens per 60 minutes'));
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalled());
    expect(lastPayload().usageAlerts).toBeNull();
  });

  it('locks the 60-minute alerts without router:write', async () => {
    allow('notification:write');
    renderTab({ ...mockRouter, usageAlerts: { cacheWrites: { enabled: true, maxTokensPerMessage: 3000 } } });
    expect(await screen.findByRole('switch', { name: /Cache writes per message/i })).toBeDisabled();
    await openAdvanced();
    expect(screen.getByLabelText('Cache write tokens per message')).toBeDisabled();
  });

  it('does not show the quota last resort toggle on a passthrough router (ROUT-1059)', async () => {
    renderTab({ ...mockRouter, kind: 'passthrough' });
    await waitFor(() => screen.getByRole('button', { name: /Save changes/i }).closest('form'));
    expect(screen.queryByRole('switch', { name: /Send quota-based models last/i })).toBeNull();
  });

  it('saves the quota priority toggle (ROUT-573)', async () => {
    renderTab();
    await waitFor(() => generalAdvanced());
    await userEvent.click(generalAdvanced());
    const sw = await screen.findByRole('switch', { name: /Priority router for the quota/i });
    expect((sw as HTMLInputElement).checked).toBe(false);
    await userEvent.click(sw);
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalledWith('proj-1', expect.objectContaining({ quotaPriority: true })));
  });

  it('saves the tool-loop toggle, in view without opening Advanced settings (ROUT-764, ROUT-1075)', async () => {
    const { setRouter } = renderTab();
    const sw = await screen.findByRole('switch', { name: /Keep the same model for every tool step of a task/i });
    expect((sw as HTMLInputElement).checked).toBe(false);
    await userEvent.click(sw);
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalledWith('proj-1', expect.objectContaining({ keepModelInToolLoop: true })));
    // the saved value reaches the router context, so the form is not left "modified"
    await waitFor(() => expect(setRouter).toHaveBeenCalledWith(expect.objectContaining({ keepModelInToolLoop: true })));
  });

  it('disables the capture switch without trace:capture and hints why (ROUT-439)', async () => {
    mockUseAuth.mockReturnValue({ can: (p: string) => p !== 'trace:capture' } as never);
    renderTab();
    await waitFor(() => generalAdvanced());
    await userEvent.click(generalAdvanced());
    const checkbox = await screen.findByLabelText(/Capture prompts and answers/i);
    expect((checkbox as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByText(/trace:capture permission/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Delete captured text/i })).toBeNull();
  });

  it('with trace:capture the switch is enabled and captured text can be deleted (ROUT-439)', async () => {
    mockUseAuth.mockReturnValue({ can: () => true } as never);
    renderTab();
    await waitFor(() => generalAdvanced());
    await userEvent.click(generalAdvanced());
    expect(((await screen.findByLabelText(/Capture prompts and answers/i)) as HTMLInputElement).disabled).toBe(false);
    expect(screen.getByRole('button', { name: /Delete captured text of this router/i })).toBeTruthy();
  });

  it('pre-fills the trace content opt-in from the router', async () => {
    renderTab({ ...mockRouter, traceContent: true });
    await waitFor(() => generalAdvanced());
    await userEvent.click(generalAdvanced());
    const checkbox = await screen.findByLabelText(/Capture prompts and answers/i);
    expect((checkbox as HTMLInputElement).checked).toBe(true);
  });

  it('pre-fills timeoutMs from router', async () => {
    renderTab();
    await waitFor(() => generalAdvanced());
    await userEvent.click(generalAdvanced());
    await waitFor(() => {
      const inputs = document.querySelectorAll('input[type="number"]') as NodeListOf<HTMLInputElement>;
      expect(inputs[0]?.value).toBe('5000');
    });
  });

  it('timeoutMs falls back to the shared default when not set on router', async () => {
    const proj = { ...mockRouter, timeoutMs: undefined };
    renderTab(proj as never);
    await waitFor(() => generalAdvanced());
    await userEvent.click(generalAdvanced());
    await waitFor(() => {
      const inputs = document.querySelectorAll('input[type="number"]') as NodeListOf<HTMLInputElement>;
      expect(inputs[0]?.value).toBe('30000');
    });
  });

  it('accepts timeoutMs 0 (no timeout) as a valid value', async () => {
    const proj = { ...mockRouter, timeoutMs: 0 };
    renderTab(proj as never);
    await waitFor(() => generalAdvanced());
    await userEvent.click(generalAdvanced());
    await waitFor(() => {
      const input = document.querySelectorAll('input[type="number"]')[0] as HTMLInputElement;
      expect(input.value).toBe('0');
      expect(input.min).toBe('0');
    });
  });

  it('changing timeoutMs makes form dirty', async () => {
    renderTab();
    await waitFor(() => generalAdvanced());
    await userEvent.click(generalAdvanced());
    await waitFor(() => expect(screen.queryByText('TTFT timeout (ms)')).not.toBeNull());
    const inputs = document.querySelectorAll('input[type="number"]');
    await userEvent.clear(inputs[0]!);
    await userEvent.type(inputs[0]!, '10000');
    const btn = screen.getByRole('button', { name: /Save changes/i }) as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
  });
});

// ── Kind label (read-only, fixed at creation) ───────────────────────────────

describe('RouterGeneralTab — kind label', () => {
  it('shows the fixed kind label, never a selector', async () => {
    renderTab();
    await waitFor(() => screen.getByPlaceholderText('My app'));
    expect(screen.getByText('Router')).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: /Kind/i })).toBeNull();
  });

  it('never sends a kind field on save', async () => {
    renderTab();
    await waitFor(() => screen.getByPlaceholderText('My app'));
    await userEvent.clear(screen.getByPlaceholderText('My app'));
    await userEvent.type(screen.getByPlaceholderText('My app'), 'Changed');
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalled());
    const [, payload] = mockUpdateRouter.mock.calls[0]!;
    expect(payload).not.toHaveProperty('kind');
  });
});

// ── Unsaved changes modal ────────────────────────────────────────────────────

describe('RouterGeneralTab — unsaved changes modal', () => {
  it('renders modal when isBlocked=true', async () => {
    mockUseUnsavedChanges.mockReturnValue({
      isBlocked: true,
      proceed: vi.fn(),
      reset: vi.fn(),
    });
    renderTab();
    await waitFor(() => expect(screen.getByTestId('unsaved-modal')).toBeTruthy());
  });
});

describe('RouterGeneralTab — notification channel override', () => {
  it('does not fetch channels without notification:write', async () => {
    allow('router:write');
    renderTab();
    await waitFor(() => generalAdvanced());
    expect(mockGetChannels).not.toHaveBeenCalled();
  });

  it('hides the section when channels cannot be listed', async () => {
    renderTab();
    await waitFor(() => generalAdvanced());
    await userEvent.click(generalAdvanced());
    expect(screen.queryByText('Notification channels')).toBeNull();
  });

  it('saves the selected channels', async () => {
    mockGetChannels.mockResolvedValue([{ id: 'c1', provider: 'webhook', name: 'hook' }, { id: 'd1', provider: 'dashboard' }]);
    renderTab();
    await waitFor(() => generalAdvanced());
    await userEvent.click(generalAdvanced());
    await userEvent.click(await screen.findByLabelText(/hook/));
    expect(screen.queryByLabelText(/d1/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalledWith('proj-1', expect.objectContaining({ notifications: { channels: ['c1'] } })));
  });
});

// ROUT-1071: the two router inhibitions live in Advanced settings (cache needs optimizers:manage, price only router:write).
describe('router cache and price inhibitions (ROUT-1071)', () => {
  const cacheName = /Inhibit rewriting the cached part/i;
  const priceName = /Inhibit serving a costlier model/i;
  const open = async () => userEvent.click(await findGeneralAdvanced());

  it('keeps both switches out of view on a router that never set them, and off once opened', async () => {
    allow('router:write', 'optimizers:manage');
    renderTab();
    await findGeneralAdvanced();
    expect(screen.queryByRole('switch', { name: cacheName })).toBeNull();
    expect(screen.queryByRole('switch', { name: priceName })).toBeNull();
    await open();
    expect((screen.getByRole('switch', { name: cacheName }) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole('switch', { name: priceName }) as HTMLInputElement).checked).toBe(false);
    expect(screen.getByText(/a lost cache is paid again on the whole context at 1\.25x the input price/)).toBeTruthy();
    expect(screen.getByText(/models costlier than the one the client asked for are left out, fallbacks included/)).toBeTruthy();
  });

  it('saves both inhibitions and never sends the removed allow* names', async () => {
    allow('router:write', 'optimizers:manage');
    renderTab();
    await open();
    await userEvent.click(screen.getByRole('switch', { name: cacheName }));
    await userEvent.click(screen.getByRole('switch', { name: priceName }));
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalledWith('proj-1', expect.objectContaining({ inhibitCacheRewrites: true, inhibitCostlierModels: true })));
    const [, payload] = mockUpdateRouter.mock.calls[0]!;
    expect(Object.keys(payload as object).filter(k => k.startsWith('allow'))).toEqual([]);
  });

  it('opens Advanced settings by itself when an inhibition is saved on, and shows the saved values', async () => {
    allow('router:write', 'optimizers:manage');
    renderTab({ ...mockRouter, inhibitCostlierModels: true });
    expect((await screen.findByRole('switch', { name: priceName }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('switch', { name: cacheName }) as HTMLInputElement).checked).toBe(false);
  });

  it('opens and focuses the block when the page is reached through #cache-price', async () => {
    allow('router:write', 'optimizers:manage');
    renderTab(mockRouter, '#cache-price');
    await screen.findByRole('switch', { name: cacheName });
    expect(document.activeElement?.id).toBe('cache-price');
  });

  it('does not take the focus back when a refused save reopens the section', async () => {
    allow('router:write', 'optimizers:manage');
    renderTab(mockRouter, '#cache-price');
    await userEvent.type(await screen.findByLabelText('Tokens per hour'), '0');
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    expect(screen.getByLabelText('Tokens per hour')).toHaveAttribute('aria-invalid', 'true');
    expect(document.activeElement?.id).not.toBe('cache-price');
  });

  it('without optimizers:manage the cache switch is disabled, names the permission, and the save does not send it', async () => {
    allow('router:write');
    renderTab({ ...mockRouter, inhibitCacheRewrites: true });
    const cache = await screen.findByRole('switch', { name: cacheName }) as HTMLInputElement;
    expect(cache.disabled).toBe(true);
    expect(cache.checked).toBe(true);
    expect(screen.getByText(/you need the permission «Optimizers – Manage»/)).toBeTruthy();
    const price = screen.getByRole('switch', { name: priceName }) as HTMLInputElement;
    expect(price.disabled).toBe(false);
    await userEvent.click(price);
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalledWith('proj-1', expect.objectContaining({ inhibitCostlierModels: true })));
    const [, payload] = mockUpdateRouter.mock.calls[0]!;
    expect(payload).not.toHaveProperty('inhibitCacheRewrites');
  });

  it('read-only: both switches locked, the docs links stay outside the locked fieldset', async () => {
    allow('router:read');
    renderTab({ ...mockRouter, inhibitCacheRewrites: true });
    for (const name of [cacheName, priceName]) {
      const sw = await screen.findByRole('switch', { name }) as HTMLInputElement;
      expect(sw.disabled).toBe(true);
    }
    const hrefs = screen.getAllByRole('link', { name: 'Open documentation' })
      .filter(a => !a.closest('fieldset:disabled'))
      .map(a => a.getAttribute('href'));
    expect(hrefs).toEqual(expect.arrayContaining([
      'https://doc.routerly.ai/next/concepts/optimizers#prompt-cache',
      'https://doc.routerly.ai/next/concepts/routing#no-promotion-beyond-the-requested-model',
    ]));
  });

  it.each(['orchestrator', 'passthrough'])('offers no inhibition and sends none on a router of kind %s', async (kind) => {
    allow('router:write', 'optimizers:manage');
    renderTab({ ...mockRouter, kind, inhibitCacheRewrites: true });
    await open();
    expect(screen.queryByRole('switch', { name: cacheName })).toBeNull();
    expect(screen.queryByRole('switch', { name: priceName })).toBeNull();
    await userEvent.type(screen.getByDisplayValue('Test Router'), 'x');
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalled());
    const [, payload] = mockUpdateRouter.mock.calls[0]!;
    expect(Object.keys(payload as object).filter(k => /^(inhibit|allow)/.test(k))).toEqual([]);
  });
});

// ROUT-1075: wording, docs link and read-only behaviour of the tool loop switch.
describe('router tool loop switch (ROUT-1075)', () => {
  const name = /Keep the same model for every tool step of a task/i;

  it('is off by default, says what it does on every protocol and links its docs section', async () => {
    renderTab();
    expect((await screen.findByRole('switch', { name }) as HTMLInputElement).checked).toBe(false);
    expect(screen.getByText(/Tool steps of a task stay on one model, on all protocols/)).toBeTruthy();
    // First docs link of the tab: the tool loop one (the accessory requests rule has the next, ROUT-1222).
    const link = screen.getAllByRole('link', { name: 'Open documentation' })[0]!;
    expect(link.getAttribute('href')).toBe('https://doc.routerly.ai/next/concepts/routing#same-model-during-tool-use-keepmodelintoolloop');
    expect(link.getAttribute('target')).toBe('_blank');
  });

  it('without router:write the switch is locked and the docs link stays usable', async () => {
    allow('router:read');
    renderTab({ ...mockRouter, keepModelInToolLoop: true });
    const sw = await screen.findByRole('switch', { name }) as HTMLInputElement;
    expect(sw.checked).toBe(true);
    expect(sw.disabled).toBe(true);
    expect(sw.closest('fieldset')!.disabled).toBe(true);
    // Every switch in view looks locked too, not only the tool loop one.
    const others = screen.getAllByRole('switch') as HTMLInputElement[];
    expect(others.length).toBeGreaterThanOrEqual(2);
    expect(others.filter(s => !s.disabled)).toEqual([]);
    expect(screen.getAllByRole('link', { name: 'Open documentation' }).map(l => l.closest('fieldset'))).toEqual([null, null]);
  });

  it.each(['orchestrator', 'passthrough'])('is not offered on a router of kind %s', async (kind) => {
    renderTab({ ...mockRouter, kind });
    await findGeneralAdvanced();
    expect(screen.queryByRole('switch', { name })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Open documentation' })).toBeNull();
  });
});

describe('RouterGeneralTab — accessory requests (ROUT-1222)', () => {
  const chat = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id, provider: 'openai', kind: 'chat', enabled: true, ...extra });
  const MODELS = [chat('anthropic/claude-haiku-4-5'), chat('openai/gpt-4o-mini'), chat('openai/gpt-4o'), { ...chat('openai/emb'), kind: 'embedding' }];
  const SWITCH = /Serve them without AI routing/i;
  const withModels = () => { allow('router:write', 'model:read'); mockGetModels.mockResolvedValue(MODELS); };

  it('is off by default, in view next to the tool-loop switch, with a documentation link', async () => {
    withModels();
    renderTab();
    const sw = await screen.findByRole('switch', { name: SWITCH });
    expect((sw as HTMLInputElement).checked).toBe(false);
    expect(screen.queryByRole('radiogroup', { name: /Who serves them/i })).toBeNull();
    const links = screen.getAllByRole('link', { name: 'Open documentation' });
    expect(links.map(l => l.getAttribute('href'))).toContain('https://doc.routerly.ai/next/concepts/routing#accessory-requests-rule');
  });

  it('turned on, no mode is preselected and Save stays disabled with the reason', async () => {
    withModels();
    renderTab();
    await userEvent.click(await screen.findByRole('switch', { name: SWITCH }));
    const group = screen.getByRole('radiogroup', { name: /Who serves them/i });
    expect(group.querySelectorAll('[aria-checked="true"]')).toHaveLength(0);
    expect(screen.getByText(/Choose who serves them/i)).toBeTruthy();
    expect((screen.getByRole('button', { name: /Save changes/i }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('saves the client-model mode', async () => {
    withModels();
    const { setRouter } = renderTab();
    await userEvent.click(await screen.findByRole('switch', { name: SWITCH }));
    await userEvent.click(screen.getByRole('radio', { name: /Model asked by the client/i }));
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalledWith('proj-1', expect.objectContaining({ auxiliaryRequests: { enabled: true, serveWith: 'client-model' } })));
    await waitFor(() => expect(setRouter).toHaveBeenCalledWith(expect.objectContaining({ auxiliaryRequests: { enabled: true, serveWith: 'client-model' } })));
  });

  it('dedicated model: the main model is required, then saved with its reserves', async () => {
    withModels();
    renderTab();
    await userEvent.click(await screen.findByRole('switch', { name: SWITCH }));
    await userEvent.click(screen.getByRole('radio', { name: /Dedicated model/i }));
    expect(screen.getByText(/Choose the model that serves them/i)).toBeTruthy();
    expect((screen.getByRole('button', { name: /Save changes/i }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/a Claude model is recommended/i)).toBeTruthy();
    const section = screen.getByTestId('auxiliary-requests');
    await userEvent.click(within(section).getByRole('combobox', { name: 'Model' }));
    // chat models only
    expect(screen.getAllByRole('option').some(o => o.textContent?.includes('openai/emb'))).toBe(false);
    expect(screen.getAllByRole('option').some(o => o.textContent?.includes('gpt-4o-mini'))).toBe(true);
    await userEvent.click(await screen.findByRole('option', { name: /claude-haiku-4-5/ }));
    await userEvent.click(within(section).getByRole('button', { name: /Advanced settings/i }));
    await userEvent.click(within(section).getByRole('button', { name: /fallback model/i }));
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalled());
    const sent = (mockUpdateRouter.mock.calls[0]![1] as { auxiliaryRequests: { modelIds: string[] } }).auxiliaryRequests;
    expect(sent.modelIds[0]).toBe('anthropic/claude-haiku-4-5');
    expect(sent.modelIds).toHaveLength(2);
    expect(sent).toMatchObject({ enabled: true, serveWith: 'models' });
  });

  it('pre-fills a saved dedicated configuration and sends it back only when changed', async () => {
    withModels();
    const router = { ...mockRouter, auxiliaryRequests: { enabled: true, serveWith: 'models', modelIds: ['anthropic/claude-haiku-4-5', 'openai/gpt-4o-mini'] } };
    renderTab(router);
    expect(((await screen.findByRole('switch', { name: SWITCH })) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByRole('radio', { name: /Dedicated model/i }).getAttribute('aria-checked')).toBe('true');
    // change only the name: the rule is not sent
    const name = screen.getByDisplayValue('Test Router');
    await userEvent.type(name, ' 2');
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalled());
    expect(mockUpdateRouter.mock.calls[0]![1]).not.toHaveProperty('auxiliaryRequests');
  });

  it('switching a saved rule off keeps its choice, saved as off', async () => {
    withModels();
    const router = { ...mockRouter, auxiliaryRequests: { enabled: true, serveWith: 'models', modelIds: ['anthropic/claude-haiku-4-5'] } };
    renderTab(router);
    await userEvent.click(await screen.findByRole('switch', { name: SWITCH }));
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalledWith('proj-1', expect.objectContaining({ auxiliaryRequests: { enabled: false, serveWith: 'models', modelIds: ['anthropic/claude-haiku-4-5'] } })));
  });

  it('a saved reserve that cannot be selected opens Advanced settings and names why', async () => {
    allow('router:write', 'model:read');
    mockGetModels.mockResolvedValue([...MODELS, chat('openai/old', { enabled: false })]);
    renderTab({ ...mockRouter, auxiliaryRequests: { enabled: true, serveWith: 'models', modelIds: ['openai/gpt-4o-mini', 'openai/old'] } });
    expect(await screen.findByTestId('auxiliary-reserves')).toBeTruthy();
    expect(await screen.findByTestId('blocked-model-notice')).toBeTruthy();
  });

  it('a blocked model nobody chose is listed, but does not open Advanced settings (ROUT-1035)', async () => {
    allow('router:write', 'model:read');
    mockGetModels.mockResolvedValue([...MODELS, chat('openai/old', { enabled: false })]);
    renderTab({ ...mockRouter, auxiliaryRequests: { enabled: true, serveWith: 'models', modelIds: ['openai/gpt-4o-mini'] } });
    await waitFor(() => expect(mockGetModels).toHaveBeenCalled());
    expect(screen.queryByTestId('auxiliary-reserves')).toBeNull();
    expect(screen.queryByTestId('blocked-model-notice')).toBeNull();
  });

  it('a pool where every chat model is blocked says nothing is selectable (ROUT-1035)', async () => {
    allow('router:write', 'model:read');
    mockGetModels.mockResolvedValue([chat('openai/old', { enabled: false })]);
    renderTab({ ...mockRouter, auxiliaryRequests: { enabled: true, serveWith: 'models', modelIds: [] } });
    expect((await screen.findAllByTestId('model-list-notice'))[0]).toBeTruthy();
  });

  it('shows the model list error and the empty list with their notices', async () => {
    allow('router:write', 'model:read');
    mockGetModels.mockRejectedValue(new Error('boom'));
    const router = { ...mockRouter, auxiliaryRequests: { enabled: true, serveWith: 'models', modelIds: ['openai/gpt-4o-mini'] } };
    const first = renderTab(router);
    expect((await screen.findAllByTestId('model-list-notice'))[0]!.textContent).toMatch(/Could not load the models/i);
    first.unmount();
    mockGetModels.mockResolvedValue([{ ...chat('openai/emb'), kind: 'embedding' }]);
    renderTab({ ...router, auxiliaryRequests: { enabled: true, serveWith: 'models', modelIds: [] } });
    expect((await screen.findAllByTestId('model-list-notice'))[0]).toBeTruthy();
  });

  it('puts the server refusal of a field under the section', async () => {
    withModels();
    mockUpdateRouter.mockRejectedValueOnce(Object.assign(new Error('Invalid auxiliaryRequests'), { status: 400, fields: [{ path: 'auxiliaryRequests.serveWith', message: 'not allowed here' }] }));
    renderTab({ ...mockRouter, auxiliaryRequests: { enabled: true, serveWith: 'models', modelIds: ['openai/gpt-4o-mini'] } });
    await userEvent.click(await screen.findByRole('radio', { name: /Model asked by the client/i }));
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    expect(await screen.findByText('not allowed here')).toBeTruthy();
  });

  it('read-only without router:write, and no model read without model:read', async () => {
    allow();
    renderTab({ ...mockRouter, auxiliaryRequests: { enabled: true, serveWith: 'models', modelIds: ['openai/gpt-4o-mini'] } });
    const sw = await screen.findByRole('switch', { name: SWITCH });
    expect((sw as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByRole('radio', { name: /Dedicated model/i }).hasAttribute('disabled')).toBe(true);
    expect(mockGetModels).not.toHaveBeenCalled();
  });

  it('is not offered on a passthrough or orchestrator router', async () => {
    renderTab({ ...mockRouter, kind: 'passthrough' });
    await findGeneralAdvanced();
    expect(screen.queryByRole('switch', { name: SWITCH })).toBeNull();
  });
});

describe('RouterGeneralTab — revision (ROUT-1254)', () => {
  // Real context state, as RouterLayout holds it: what setRouter receives is what the next save reads.
  function renderWithState() {
    function LayoutWrapper() {
      const [router, setRouter] = useState<Record<string, unknown> | null>(mockRouter);
      return <Outlet context={{ router, setRouter }} />;
    }
    return render(
      <MemoryRouter initialEntries={['/dashboard/routers/proj-1/general']}>
        <Routes>
          <Route path="/dashboard/routers/:id" element={<LayoutWrapper />}>
            <Route path="general" element={<RouterGeneralTab />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
  }

  it('two saves in a row: the second sends the revision the first one returned, no false conflict', async () => {
    let n = 0;
    mockUpdateRouter.mockImplementation(async (_id, body) => ({ ...mockRouter, ...(body as object), revision: `r${++n + 1}` }));
    renderWithState();
    const name = await screen.findByPlaceholderText('My app');
    await userEvent.clear(name);
    await userEvent.type(name, 'First');
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalledTimes(1));
    expect(mockUpdateRouter.mock.calls[0]![1]).toMatchObject({ revision: 'r1', name: 'First' });
    // The form starts again from the response: the saved name, nothing left "modified".
    await waitFor(() => expect((screen.getByPlaceholderText('My app') as HTMLInputElement).value).toBe('First'));
    await userEvent.clear(screen.getByPlaceholderText('My app'));
    await userEvent.type(screen.getByPlaceholderText('My app'), 'Second');
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalledTimes(2));
    expect(mockUpdateRouter.mock.calls[1]![1]).toMatchObject({ revision: 'r2', name: 'Second' });
  });

  it('a 409 revision_conflict shows the conflict notice instead of the form error (ROUT-1255)', async () => {
    mockUpdateRouter.mockRejectedValueOnce(Object.assign(new Error('This was changed after the page was opened: nothing was saved. Reload the page to see the current data.'), { status: 409, code: 'revision_conflict' }));
    renderWithState();
    await userEvent.type(await screen.findByPlaceholderText('My app'), 'x');
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    expect(await screen.findByTestId('revision-conflict')).toBeInTheDocument();
    expect(document.querySelector('.form-error')).toBeNull();
  });
});

// ROUT-1336: reasoning shown to the client, three choices; absent = the provider's answer as is.
describe('RouterGeneralTab — reasoning shown to the client (ROUT-1336)', () => {
  const radio = (name: RegExp) => screen.findByRole('radio', { name });
  const save = () => userEvent.click(screen.getByRole('button', { name: /Save changes/i }));

  it('a router without the field shows "As the provider sends it" and saving something else does not write it', async () => {
    renderTab();
    expect((await radio(/As the provider sends it/i)).getAttribute('aria-checked')).toBe('true');
    await userEvent.type(await screen.findByDisplayValue('Test Router'), 'x');
    await save();
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalled());
    expect(mockUpdateRouter.mock.calls[0]![1]).not.toHaveProperty('reasoningOutput');
  });

  it.each([['Standard field', 'standard'], ['Hide from the client', 'hide']] as const)('saves %s and reads it back', async (label, value) => {
    const { setRouter } = renderTab();
    await userEvent.click(await radio(new RegExp(label, 'i')));
    await save();
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalledWith('proj-1', expect.objectContaining({ reasoningOutput: value })));
    await waitFor(() => expect(setRouter).toHaveBeenCalledWith(expect.objectContaining({ reasoningOutput: value })));
  });

  it('shows the saved value and going back to "As the provider sends it" clears it (null)', async () => {
    renderTab({ ...mockRouter, reasoningOutput: 'hide' });
    expect((await radio(/Hide from the client/i)).getAttribute('aria-checked')).toBe('true');
    await userEvent.click(await radio(/As the provider sends it/i));
    await save();
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalledWith('proj-1', expect.objectContaining({ reasoningOutput: null })));
  });

  it('without router:write the choice is read-only and there is no save button', async () => {
    allow('settings:read');
    renderTab({ ...mockRouter, reasoningOutput: 'standard' });
    const std = await radio(/Standard field/i);
    expect(std.getAttribute('aria-checked')).toBe('true');
    expect((std as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: /Save changes/i })).toBeNull();
  });
});
