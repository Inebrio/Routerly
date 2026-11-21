import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route, Outlet } from 'react-router-dom';
import { RouterRewriteTab } from './RouterRewriteTab';

vi.mock('../../api', () => ({ updateRouter: vi.fn(), getModels: vi.fn() }));
vi.mock('../../AuthContext', () => ({ useAuth: vi.fn() }));

// Plain <select> so onChange fires on selectOptions.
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

import { updateRouter, getModels } from '../../api';
import { useAuth } from '../../AuthContext';

const mockUpdate = vi.mocked(updateRouter as (...a: unknown[]) => Promise<unknown>);
const mockGetModels = vi.mocked(getModels as () => Promise<unknown>);
const mockUseAuth = vi.mocked(useAuth);
const setRouter = vi.fn();

const base = { id: 'r1', name: 'Test', kind: 'router', models: [{ modelId: 'openai/gpt-4o' }] };
const withRewrite = { ...base, rewrite: { enabled: true, modelId: 'ollama/llama3', intensity: 'medium', timeoutMs: 20000, maxExtraCostUsd: 0.01 } };

function setAuth(perms: string[]) {
  mockUseAuth.mockReturnValue({ can: (p: string) => perms.includes(p) } as unknown as ReturnType<typeof useAuth>);
}

function renderTab(router: Record<string, unknown>) {
  function Wrapper() { return <Outlet context={{ router, setRouter }} />; }
  return render(
    <MemoryRouter initialEntries={['/dashboard/routers/r1/rewrite']}>
      <Routes>
        <Route path="/dashboard/routers/:id" element={<Wrapper />}>
          <Route path="rewrite" element={<RouterRewriteTab />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  setAuth(['optimizers:read', 'optimizers:manage', 'router:write']);
  mockGetModels.mockResolvedValue([
    { id: 'ollama/llama3', name: 'llama3', provider: 'ollama', capabilities: { chat: true } },
    { id: 'openai/gpt-4o', name: 'gpt-4o', provider: 'openai', capabilities: { chat: true } },
  ]);
  mockUpdate.mockResolvedValue({ ...base });
});

describe('RouterRewriteTab', () => {
  it('shows a policy row with its state checkbox, description and visible defaults, no general switch', async () => {
    renderTab(base);
    const box = await screen.findByRole('checkbox', { name: 'Enable response rewrite' }) as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(screen.getByText(/delivered as they are, with no extra call/)).toBeTruthy();
    expect(screen.getByText(/Time allowed for one rewrite.*Default: 30000\./)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Enable rewrite' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Turn off' })).toBeNull();
    expect(screen.queryByText(/EU AI Act/)).toBeNull();
    await userEvent.click(box);
    expect(screen.getByText(/EU AI Act/)).toBeTruthy();
  });

  it('refuses to save an enabled rewrite without a model', async () => {
    renderTab(base);
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Enable response rewrite' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getAllByText('Pick a rewrite model.').length).toBeGreaterThan(0);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('saves the chosen options as the router rewrite', async () => {
    renderTab(base);
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Enable response rewrite' }));
    await userEvent.selectOptions(screen.getByLabelText('Rewrite model'), 'ollama/llama3');
    await userEvent.selectOptions(screen.getByLabelText('Intensity'), 'strong');
    await userEvent.type(screen.getByLabelText('Timeout (ms)'), '15000');
    await userEvent.type(screen.getByLabelText('Extra cost cap per rewrite (USD)'), '0.02');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    expect(mockUpdate).toHaveBeenCalledWith('r1', {
      name: 'Test', models: base.models,
      rewrite: { enabled: true, intensity: 'strong', modelId: 'ollama/llama3', timeoutMs: 15000, maxExtraCostUsd: 0.02 },
    });
    expect(setRouter).toHaveBeenCalled();
  });

  it('loads the stored values and turning it off saves enabled false, keeping the rest', async () => {
    renderTab(withRewrite);
    expect(await screen.findByDisplayValue('20000')).toBeTruthy();
    expect((screen.getByLabelText('Rewrite model') as HTMLSelectElement).value).toBe('ollama/llama3');
    await userEvent.click(screen.getByRole('checkbox', { name: 'Enable response rewrite' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    expect((mockUpdate.mock.calls[0]![1] as { rewrite: Record<string, unknown> }).rewrite).toMatchObject({ enabled: false, modelId: 'ollama/llama3', intensity: 'medium', timeoutMs: 20000 });
  });

  it('rejects a non positive number before any request', async () => {
    renderTab(withRewrite);
    const input = await screen.findByDisplayValue('20000');
    await userEvent.clear(input);
    await userEvent.type(input, '-5');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByText('Enter a positive number.')).toBeTruthy();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('shows the API error when the save fails', async () => {
    mockUpdate.mockRejectedValueOnce(new Error('modelId "x" is not a known model'));
    renderTab(withRewrite);
    await userEvent.click(await screen.findByRole('button', { name: 'Save' }));
    expect(await screen.findByText('modelId "x" is not a known model')).toBeTruthy();
  });

  it('is read-only without the manage permission: no controls to change or save', async () => {
    setAuth(['optimizers:read']);
    renderTab(withRewrite);
    const model = await screen.findByLabelText('Rewrite model');
    expect((model as HTMLSelectElement).disabled).toBe(true);
    expect((screen.getByDisplayValue('20000') as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect((screen.getByRole('checkbox', { name: 'Enable response rewrite' }) as HTMLInputElement).disabled).toBe(true);
  });

  it('shows a no-permission message without optimizers:read and makes no request', async () => {
    setAuth([]);
    renderTab(base);
    expect(await screen.findByText("You don't have permission to view the response rewrite.")).toBeTruthy();
    expect(mockGetModels).not.toHaveBeenCalled();
  });
});
