import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route, Outlet } from 'react-router-dom';
import { RouterGeneralTab } from './RouterGeneralTab';

vi.mock('../../api', () => ({
  createRouter: vi.fn(),
  updateRouter: vi.fn(),
  getSettings: vi.fn(),
  getNotificationChannels: vi.fn(),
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

import { createRouter, updateRouter, getSettings, getNotificationChannels } from '../../api';
const mockGetChannels = vi.mocked(getNotificationChannels as () => Promise<unknown>);
import { useUnsavedChanges } from '../../hooks/useUnsavedChanges';
import { useAuth } from '../../AuthContext';
const mockUseAuth = vi.mocked(useAuth);
const allow = (...perms: string[]) =>
  mockUseAuth.mockReturnValue({ can: (p: string) => perms.includes(p) } as unknown as ReturnType<typeof useAuth>);

const mockCreateRouter = vi.mocked(createRouter as (...a: unknown[]) => Promise<unknown>);
const mockUpdateRouter = vi.mocked(updateRouter as (...a: unknown[]) => Promise<unknown>);
const mockGetSettings = vi.mocked(getSettings as () => Promise<unknown>);
const mockUseUnsavedChanges = vi.mocked(useUnsavedChanges);

const mockRouter = {
  id: 'proj-1',
  name: 'Test Router',
  models: [{ modelId: 'openai/gpt-4o' }],
  tokens: [],
  timeoutMs: 5000,
  routingModelId: 'openai/gpt-4o',
};

function renderTab(router: Record<string, unknown> | null = mockRouter) {
  const setRouter = vi.fn();
  function LayoutWrapper() {
    return <Outlet context={{ router, setRouter }} />;
  }
  return {
    setRouter,
    ...render(
      <MemoryRouter initialEntries={[`/dashboard/routers/${router ? 'proj-1' : 'new'}/general`]}>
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
  mockUpdateRouter.mockResolvedValue({ ...mockRouter });
  mockGetChannels.mockRejectedValue(new Error('403'));
  allow('notification:write', 'settings:read', 'router:write', 'trace:capture');
  mockCreateRouter.mockResolvedValue({ id: 'proj-new', name: 'New', models: [], token: 'sk-rt-abc123' });
  mockUseUnsavedChanges.mockReturnValue({ isBlocked: false, proceed: vi.fn(), reset: vi.fn() });
});

afterEach(() => vi.clearAllMocks());

// ── Edit mode ────────────────────────────────────────────────────────────────

describe('RouterGeneralTab — edit mode render', () => {
  it('shows Save Changes button when editing', async () => {
    renderTab();
    await waitFor(() => expect(screen.getByRole('button', { name: /Save Changes/i })).toBeTruthy());
  });

  it('pre-fills name input from router', async () => {
    renderTab();
    await waitFor(() => {
      const input = screen.getByPlaceholderText('My App') as HTMLInputElement;
      expect(input.value).toBe('Test Router');
    });
  });

  it('Save Changes disabled when form is clean', async () => {
    renderTab();
    await waitFor(() => {
      const btn = screen.getByRole('button', { name: /Save Changes/i }) as HTMLButtonElement;
      expect(btn.disabled).toBe(true);
    });
  });

  it('Save Changes enabled when name is changed', async () => {
    renderTab();
    await waitFor(() => screen.getByPlaceholderText('My App'));
    const input = screen.getByPlaceholderText('My App');
    await userEvent.clear(input);
    await userEvent.type(input, 'New Name');
    const btn = screen.getByRole('button', { name: /Save Changes/i }) as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
  });

  it('shows connection info block with publicUrl from settings', async () => {
    renderTab();
    await waitFor(() =>
      expect(screen.queryByText('How to connect')).not.toBeNull()
    );
    // One snippet per SDK, plus curl, each carrying the configured endpoint.
    await waitFor(() =>
      expect(screen.queryAllByText(/api\.example\.com/).length).toBeGreaterThan(0)
    );
    expect(screen.queryByText('OpenAI SDK')).not.toBeNull();
    expect(screen.queryByText('Anthropic SDK')).not.toBeNull();
    expect(screen.queryByText('curl')).not.toBeNull();
    // The Anthropic client appends /v1 itself, so its base URL must not carry one.
    expect(screen.getByText(/from anthropic import Anthropic/).textContent)
      .toContain('base_url="https://api.example.com"');
  });

  it('falls back to window.location when publicUrl is empty', async () => {
    mockGetSettings.mockResolvedValueOnce({ publicUrl: '', port: 3000 });
    renderTab();
    await waitFor(() =>
      expect(screen.queryByText('How to connect')).not.toBeNull()
    );
  });

  it('is read-only without router:write: inputs disabled, no Save button', async () => {
    allow('settings:read');
    renderTab();
    const name = await screen.findByDisplayValue('Test Router');
    expect(name.closest('fieldset')?.disabled).toBe(true);
    expect(screen.queryByRole('button', { name: /Save Changes/i })).toBeNull();
  });

  it('does not call getSettings without settings:read', async () => {
    mockGetSettings.mockClear();
    allow('router:write');
    renderTab();
    await waitFor(() => expect(screen.getByRole('button', { name: /Save Changes/i })).toBeTruthy());
    expect(mockGetSettings).not.toHaveBeenCalled();
  });

  it('falls back when getSettings rejects', async () => {
    mockGetSettings.mockRejectedValueOnce(new Error('fail'));
    renderTab();
    // Should still render without crashing
    await waitFor(() => expect(screen.getByRole('button', { name: /Save Changes/i })).toBeTruthy());
  });

  it('calls updateRouter on save and updates form', async () => {
    renderTab();
    await waitFor(() => screen.getByPlaceholderText('My App'));
    const input = screen.getByPlaceholderText('My App');
    await userEvent.clear(input);
    await userEvent.type(input, 'Updated Name');
    await userEvent.click(screen.getByRole('button', { name: /Save Changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalledWith('proj-1', expect.objectContaining({ name: 'Updated Name' })));
  });

  it('keeps per-model routing prompts when saving (ROUT-294)', async () => {
    renderTab({ ...mockRouter, models: [{ modelId: 'openai/gpt-4o', prompt: 'hard tasks' }, { modelId: 'openai/gpt-4o-mini' }] });
    await waitFor(() => screen.getByPlaceholderText('My App'));
    await userEvent.type(screen.getByPlaceholderText('My App'), '2');
    await userEvent.click(screen.getByRole('button', { name: /Save Changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalledWith('proj-1', expect.objectContaining({
      models: [{ modelId: 'openai/gpt-4o', prompt: 'hard tasks' }, { modelId: 'openai/gpt-4o-mini' }],
    })));
  });

  it('shows error on updateRouter failure', async () => {
    mockUpdateRouter.mockRejectedValueOnce(new Error('Server error'));
    renderTab();
    await waitFor(() => screen.getByPlaceholderText('My App'));
    await userEvent.clear(screen.getByPlaceholderText('My App'));
    await userEvent.type(screen.getByPlaceholderText('My App'), 'Changed');
    await userEvent.click(screen.getByRole('button', { name: /Save Changes/i }));
    await waitFor(() => expect(screen.getByText('Server error')).toBeTruthy());
  });

  it('shows generic error when non-Error thrown on save', async () => {
    mockUpdateRouter.mockRejectedValueOnce('string error');
    renderTab();
    await waitFor(() => screen.getByPlaceholderText('My App'));
    await userEvent.clear(screen.getByPlaceholderText('My App'));
    await userEvent.type(screen.getByPlaceholderText('My App'), 'Changed');
    await userEvent.click(screen.getByRole('button', { name: /Save Changes/i }));
    await waitFor(() => expect(screen.getByText('Error saving router')).toBeTruthy());
  });

  it('includes payload with routingModelId when present', async () => {
    renderTab();
    await waitFor(() => screen.getByPlaceholderText('My App'));
    await userEvent.clear(screen.getByPlaceholderText('My App'));
    await userEvent.type(screen.getByPlaceholderText('My App'), 'New');
    await userEvent.click(screen.getByRole('button', { name: /Save Changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalledWith(
      'proj-1',
      expect.objectContaining({ routingModelId: 'openai/gpt-4o' })
    ));
  });

  it('omits routingModelId when not set on router', async () => {
    const proj = { ...mockRouter, routingModelId: undefined };
    renderTab(proj as never);
    await waitFor(() => screen.getByPlaceholderText('My App'));
    await userEvent.clear(screen.getByPlaceholderText('My App'));
    await userEvent.type(screen.getByPlaceholderText('My App'), 'Changed');
    await userEvent.click(screen.getByRole('button', { name: /Save Changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalled());
    const [, payload] = mockUpdateRouter.mock.calls[0]!;
    expect(payload).not.toHaveProperty('routingModelId');
  });
});

describe('RouterGeneralTab — Advanced settings toggle', () => {
  it('advanced settings hidden by default', async () => {
    renderTab();
    await waitFor(() => screen.getByRole('button', { name: /Advanced settings/i }));
    expect(screen.queryByText('TTFT Timeout (ms)')).toBeNull();
  });

  it('shows TTFT timeout input after clicking Advanced settings', async () => {
    renderTab();
    await waitFor(() => screen.getByRole('button', { name: /Advanced settings/i }));
    await userEvent.click(screen.getByRole('button', { name: /Advanced settings/i }));
    await waitFor(() => expect(screen.queryByText('TTFT Timeout (ms)')).not.toBeNull());
  });

  it('shows the local-provider timeout warning only for ollama models with low timeout', async () => {
    renderTab({ ...mockRouter, timeoutMs: 2000, models: [{ modelId: 'ollama/llama3' }] });
    await waitFor(() => screen.getByRole('button', { name: /Advanced settings/i }));
    await userEvent.click(screen.getByRole('button', { name: /Advanced settings/i }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('30000'));
  });

  it('no timeout warning for cloud models', async () => {
    renderTab({ ...mockRouter, timeoutMs: 2000 });
    await waitFor(() => screen.getByRole('button', { name: /Advanced settings/i }));
    await userEvent.click(screen.getByRole('button', { name: /Advanced settings/i }));
    await waitFor(() => screen.getByText('TTFT Timeout (ms)'));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('clicking Advanced settings again hides the section', async () => {
    renderTab();
    await waitFor(() => screen.getByRole('button', { name: /Advanced settings/i }));
    await userEvent.click(screen.getByRole('button', { name: /Advanced settings/i }));
    await waitFor(() => expect(screen.queryByText('TTFT Timeout (ms)')).not.toBeNull());
    await userEvent.click(screen.getByRole('button', { name: /Advanced settings/i }));
    await waitFor(() => expect(screen.queryByText('TTFT Timeout (ms)')).toBeNull());
  });

  it('saves the trace content opt-in', async () => {
    renderTab();
    await waitFor(() => screen.getByRole('button', { name: /Advanced settings/i }));
    await userEvent.click(screen.getByRole('button', { name: /Advanced settings/i }));
    const checkbox = await screen.findByLabelText(/Capture prompts and answers/i);
    expect((checkbox as HTMLInputElement).checked).toBe(false);
    await userEvent.click(checkbox);
    await userEvent.click(screen.getByRole('button', { name: /Save Changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalledWith('proj-1', expect.objectContaining({ traceContent: true })));
  });

  it('saves the moderation fallback toggle and pre-fills it from the router', async () => {
    renderTab();
    await waitFor(() => screen.getByRole('button', { name: /Advanced settings/i }));
    await userEvent.click(screen.getByRole('button', { name: /Advanced settings/i }));
    const checkbox = await screen.findByRole('switch', { name: /Switch model on moderation refusal/i }); // shared Toggle
    expect((checkbox as HTMLInputElement).checked).toBe(false);
    await userEvent.click(checkbox);
    await userEvent.click(screen.getByRole('button', { name: /Save Changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalledWith('proj-1', expect.objectContaining({ moderationFallback: true })));
  });

  it('saves the requested-model toggle (ROUT-693)', async () => {
    renderTab();
    await waitFor(() => screen.getByRole('button', { name: /Advanced settings/i }));
    await userEvent.click(screen.getByRole('button', { name: /Advanced settings/i }));
    const sw = await screen.findByRole('switch', { name: /Serve the model the client names/i });
    expect((sw as HTMLInputElement).checked).toBe(false);
    await userEvent.click(sw);
    await userEvent.click(screen.getByRole('button', { name: /Save Changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalledWith('proj-1', expect.objectContaining({ honorRequestedModel: true })));
  });

  it('saves the tool-loop toggle (ROUT-764)', async () => {
    renderTab();
    await waitFor(() => screen.getByRole('button', { name: /Advanced settings/i }));
    await userEvent.click(screen.getByRole('button', { name: /Advanced settings/i }));
    const sw = await screen.findByRole('switch', { name: /Keep the model during tool-call loops/i });
    expect((sw as HTMLInputElement).checked).toBe(false);
    await userEvent.click(sw);
    await userEvent.click(screen.getByRole('button', { name: /Save Changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalledWith('proj-1', expect.objectContaining({ keepModelInToolLoop: true })));
  });

  it('disables the capture switch without trace:capture and hints why (ROUT-439)', async () => {
    mockUseAuth.mockReturnValue({ can: (p: string) => p !== 'trace:capture' } as never);
    renderTab();
    await waitFor(() => screen.getByRole('button', { name: /Advanced settings/i }));
    await userEvent.click(screen.getByRole('button', { name: /Advanced settings/i }));
    const checkbox = await screen.findByLabelText(/Capture prompts and answers/i);
    expect((checkbox as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByText(/trace:capture permission/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Delete captured text/i })).toBeNull();
  });

  it('with trace:capture the switch is enabled and captured text can be deleted (ROUT-439)', async () => {
    mockUseAuth.mockReturnValue({ can: () => true } as never);
    renderTab();
    await waitFor(() => screen.getByRole('button', { name: /Advanced settings/i }));
    await userEvent.click(screen.getByRole('button', { name: /Advanced settings/i }));
    expect(((await screen.findByLabelText(/Capture prompts and answers/i)) as HTMLInputElement).disabled).toBe(false);
    expect(screen.getByRole('button', { name: /Delete captured text of this router/i })).toBeTruthy();
  });

  it('pre-fills the trace content opt-in from the router', async () => {
    renderTab({ ...mockRouter, traceContent: true });
    await waitFor(() => screen.getByRole('button', { name: /Advanced settings/i }));
    await userEvent.click(screen.getByRole('button', { name: /Advanced settings/i }));
    const checkbox = await screen.findByLabelText(/Capture prompts and answers/i);
    expect((checkbox as HTMLInputElement).checked).toBe(true);
  });

  it('pre-fills timeoutMs from router', async () => {
    renderTab();
    await waitFor(() => screen.getByRole('button', { name: /Advanced settings/i }));
    await userEvent.click(screen.getByRole('button', { name: /Advanced settings/i }));
    await waitFor(() => {
      const inputs = document.querySelectorAll('input[type="number"]') as NodeListOf<HTMLInputElement>;
      expect(inputs[0]?.value).toBe('5000');
    });
  });

  it('timeoutMs falls back to the shared default when not set on router', async () => {
    const proj = { ...mockRouter, timeoutMs: undefined };
    renderTab(proj as never);
    await waitFor(() => screen.getByRole('button', { name: /Advanced settings/i }));
    await userEvent.click(screen.getByRole('button', { name: /Advanced settings/i }));
    await waitFor(() => {
      const inputs = document.querySelectorAll('input[type="number"]') as NodeListOf<HTMLInputElement>;
      expect(inputs[0]?.value).toBe('30000');
    });
  });

  it('accepts timeoutMs 0 (no timeout) as a valid value', async () => {
    const proj = { ...mockRouter, timeoutMs: 0 };
    renderTab(proj as never);
    await waitFor(() => screen.getByRole('button', { name: /Advanced settings/i }));
    await userEvent.click(screen.getByRole('button', { name: /Advanced settings/i }));
    await waitFor(() => {
      const input = document.querySelectorAll('input[type="number"]')[0] as HTMLInputElement;
      expect(input.value).toBe('0');
      expect(input.min).toBe('0');
    });
  });

  it('changing timeoutMs makes form dirty', async () => {
    renderTab();
    await waitFor(() => screen.getByRole('button', { name: /Advanced settings/i }));
    await userEvent.click(screen.getByRole('button', { name: /Advanced settings/i }));
    await waitFor(() => expect(screen.queryByText('TTFT Timeout (ms)')).not.toBeNull());
    const inputs = document.querySelectorAll('input[type="number"]');
    await userEvent.clear(inputs[0]!);
    await userEvent.type(inputs[0]!, '10000');
    const btn = screen.getByRole('button', { name: /Save Changes/i }) as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
  });
});

// ── Copy endpoint ────────────────────────────────────────────────────────────

describe('RouterGeneralTab — copy endpoint', () => {
  it('Copy button copies endpoint and shows "Copied!"', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderTab();
    await waitFor(() => screen.getAllByRole('button', { name: /Copy/i }));
    const btns = screen.getAllByRole('button', { name: /Copy/i });
    await userEvent.click(btns[0]!);
    await waitFor(() => expect(writeText).toHaveBeenCalled());
  });

});

// ── Kind label (read-only, fixed at creation) ───────────────────────────────

describe('RouterGeneralTab — kind label', () => {
  it('shows the fixed kind label, never a selector', async () => {
    renderTab();
    await waitFor(() => screen.getByPlaceholderText('My App'));
    expect(screen.getByText('Router')).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: /Kind/i })).toBeNull();
  });

  it('never sends a kind field on save', async () => {
    renderTab();
    await waitFor(() => screen.getByPlaceholderText('My App'));
    await userEvent.clear(screen.getByPlaceholderText('My App'));
    await userEvent.type(screen.getByPlaceholderText('My App'), 'Changed');
    await userEvent.click(screen.getByRole('button', { name: /Save Changes/i }));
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
    await waitFor(() => screen.getByRole('button', { name: /Advanced settings/i }));
    expect(mockGetChannels).not.toHaveBeenCalled();
  });

  it('hides the section when channels cannot be listed', async () => {
    renderTab();
    await waitFor(() => screen.getByRole('button', { name: /Advanced settings/i }));
    await userEvent.click(screen.getByRole('button', { name: /Advanced settings/i }));
    expect(screen.queryByText('Notification channels')).toBeNull();
  });

  it('saves the selected channels', async () => {
    mockGetChannels.mockResolvedValue([{ id: 'c1', provider: 'webhook', name: 'hook' }, { id: 'd1', provider: 'dashboard' }]);
    renderTab();
    await waitFor(() => screen.getByRole('button', { name: /Advanced settings/i }));
    await userEvent.click(screen.getByRole('button', { name: /Advanced settings/i }));
    await userEvent.click(await screen.findByLabelText(/hook/));
    expect(screen.queryByLabelText(/d1/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalledWith('proj-1', expect.objectContaining({ notifications: { channels: ['c1'] } })));
  });
});
