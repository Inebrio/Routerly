import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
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
      {options.map(o => <option key={o.value} value={o.value} data-blocked={(o as { blocked?: string }).blocked}>{o.label}</option>)}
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
  setAuth(['optimizers:read', 'optimizers:manage', 'router:write', 'model:read']);
  mockGetModels.mockResolvedValue([
    { id: 'ollama/llama3', name: 'llama3', provider: 'ollama', capabilities: { chat: true } },
    { id: 'openai/gpt-4o', name: 'gpt-4o', provider: 'openai', capabilities: { chat: true } },
  ]);
  mockUpdate.mockResolvedValue({ ...base });
});

const openAdvanced = async () => userEvent.click(await screen.findByRole('button', { name: 'Advanced settings' }));
const modelSelects = () => within(screen.getByTestId('rewrite-fallback')).getAllByRole('combobox') as HTMLSelectElement[];

describe('RouterRewriteTab', () => {
  it('off: only the switch and its description; privacy notice and options appear when turned on', async () => {
    renderTab(base);
    const box = await screen.findByRole('switch', { name: 'Rewrite the answer' }) as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(screen.getByText(/delivered as they are, with no extra call/)).toBeTruthy();
    expect(screen.queryByTestId('rewrite-advanced')).toBeNull();
    expect(screen.queryByText(/EU AI Act/)).toBeNull();
    await userEvent.click(box);
    expect(screen.getByText(/EU AI Act/)).toBeTruthy();
    expect(screen.getByLabelText('Intensity')).toBeTruthy();
  });

  it('keeps limits, streaming and cost in Advanced settings, closed by default', async () => {
    renderTab(withRewrite);
    await screen.findByLabelText('Intensity');
    expect(screen.queryByLabelText('Timeout (ms)')).toBeNull();
    expect(screen.queryByLabelText('Extra cost cap per rewrite (USD)')).toBeNull();
    await openAdvanced();
    expect(screen.getByText(/Time allowed for one rewrite.*Default: 30000\./)).toBeTruthy();
    expect(screen.getByLabelText('Longest rewrite accepted (characters)')).toBeTruthy();
    expect(screen.getByLabelText('Streaming: characters held before the rewrite')).toBeTruthy();
  });

  it('refuses to save an enabled rewrite without a model', async () => {
    renderTab(base);
    await userEvent.click(await screen.findByRole('switch', { name: 'Rewrite the answer' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getAllByText('Pick a rewrite model.').length).toBeGreaterThan(0);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('saves the chosen options with the ordered reserves as the router rewrite', async () => {
    renderTab(base);
    await userEvent.click(await screen.findByRole('switch', { name: 'Rewrite the answer' }));
    await userEvent.click(screen.getByRole('button', { name: 'Add Fallback Model' }));
    await userEvent.selectOptions(modelSelects()[0]!, 'ollama/llama3');
    await userEvent.click(screen.getByRole('button', { name: 'Add Fallback Model' }));
    await userEvent.selectOptions(screen.getByLabelText('Intensity'), 'strong');
    await openAdvanced();
    await userEvent.type(screen.getByLabelText('Timeout (ms)'), '15000');
    await userEvent.type(screen.getByLabelText('Extra cost cap per rewrite (USD)'), '0.02');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    expect(mockUpdate).toHaveBeenCalledWith('r1', {
      name: 'Test', models: base.models,
      rewrite: { enabled: true, intensity: 'strong', modelId: 'ollama/llama3', fallbackModelIds: ['openai/gpt-4o'], timeoutMs: 15000, maxExtraCostUsd: 0.02 },
    });
    expect(setRouter).toHaveBeenCalled();
  });

  it('loads the stored models in order and the stored values; turning off saves enabled false, keeping the rest', async () => {
    renderTab({ ...base, rewrite: { ...withRewrite.rewrite, fallbackModelIds: ['openai/gpt-4o'] } });
    await screen.findByLabelText('Intensity');
    expect(modelSelects().map(x => x.value)).toEqual(['ollama/llama3', 'openai/gpt-4o']);
    expect(screen.getByText('main')).toBeTruthy();
    await openAdvanced();
    expect(screen.getByDisplayValue('20000')).toBeTruthy();
    await userEvent.click(screen.getByRole('switch', { name: 'Rewrite the answer' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    expect((mockUpdate.mock.calls[0]![1] as { rewrite: Record<string, unknown> }).rewrite).toMatchObject({ enabled: false, modelId: 'ollama/llama3', fallbackModelIds: ['openai/gpt-4o'], intensity: 'medium', timeoutMs: 20000 });
  });

  it('rejects a non positive number before any request', async () => {
    renderTab(withRewrite);
    await openAdvanced();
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
    await screen.findByLabelText('Intensity');
    expect(modelSelects()[0]!.disabled).toBe(true);
    await openAdvanced();
    expect((screen.getByDisplayValue('20000') as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect((screen.getByRole('switch', { name: 'Rewrite the answer' }) as HTMLInputElement).disabled).toBe(true);
  });

  it('shows a no-permission message without optimizers:read and makes no request', async () => {
    setAuth([]);
    renderTab(base);
    expect(await screen.findByText("You don't have permission to view the response rewrite.")).toBeTruthy();
    expect(mockGetModels).not.toHaveBeenCalled();
  });
});

describe('RouterRewriteTab models (ROUT-899)', () => {
  const m = (id: string, extra: object = {}) => ({ id, provider: 'openai', ...extra });
  const cfg = { ...base, rewrite: { ...withRewrite.rewrite, modelId: 'ok', fallbackModelIds: ['off', 'ok2'] } };

  it('a disabled reserve keeps its place with the notice and is saved unchanged', async () => {
    mockGetModels.mockResolvedValue([m('ok'), m('ok2'), m('off', { enabled: false })]);
    renderTab(cfg);
    await screen.findByLabelText('Intensity');
    // the mocked select exposes the reason the real one shows as a notice
    await waitFor(() => expect(modelSelects()[1]!.querySelector('option[value="off"]')).toHaveAttribute('data-blocked', 'disabled'));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    const [, payload] = mockUpdate.mock.calls[0] as [string, { rewrite: { modelId: string; fallbackModelIds: string[] } }];
    expect([payload.rewrite.modelId, ...payload.rewrite.fallbackModelIds]).toEqual(['ok', 'off', 'ok2']);
  });

  it('without model:read the tab renders, with no request', async () => {
    setAuth(['optimizers:read']);
    renderTab(cfg);
    expect(await screen.findByLabelText('Intensity')).toBeInTheDocument();
    expect(mockGetModels).not.toHaveBeenCalled();
  });
});
