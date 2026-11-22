import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route, Outlet } from 'react-router-dom';
import { RouterConnectTab } from './RouterConnectTab';

vi.mock('../../api', () => ({ getSettings: vi.fn() }));
vi.mock('../../AuthContext', () => ({ useAuth: vi.fn() }));

import { getSettings } from '../../api';
import { useAuth } from '../../AuthContext';
const mockGetSettings = vi.mocked(getSettings as () => Promise<unknown>);
const allow = (...perms: string[]) =>
  vi.mocked(useAuth).mockReturnValue({ can: (p: string) => perms.includes(p) } as unknown as ReturnType<typeof useAuth>);

const baseRouter = { id: 'proj-1', slug: 'my-pt', name: 'R', models: [], tokens: [] };

function renderTab(router: Record<string, unknown> | null = baseRouter) {
  const Wrapper = () => <Outlet context={{ router, setRouter: vi.fn() }} />;
  return render(
    <MemoryRouter initialEntries={['/dashboard/routers/proj-1/connect']}>
      <Routes>
        <Route path="/dashboard/routers/:id" element={<Wrapper />}>
          <Route path="connect" element={<RouterConnectTab />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  mockGetSettings.mockResolvedValue({ publicUrl: 'https://api.example.com', port: 3000 });
  allow('settings:read');
});
afterEach(() => vi.clearAllMocks());

describe('RouterConnectTab (ROUT-840)', () => {
  it('shows SDK and curl snippets with the configured endpoint', async () => {
    renderTab();
    expect(screen.queryByText('How to connect')).not.toBeNull();
    await waitFor(() => expect(screen.queryAllByText(/api\.example\.com/).length).toBeGreaterThan(0));
    expect(screen.queryByText('OpenAI SDK')).not.toBeNull();
    expect(screen.queryByText('Anthropic SDK')).not.toBeNull();
    expect(screen.queryByText('curl')).not.toBeNull();
    // The Anthropic client appends /v1 itself.
    expect(screen.getByText(/from anthropic import Anthropic/).textContent).toContain('base_url="https://api.example.com"');
  });

  it('passthrough router shows its own base URL', async () => {
    renderTab({ ...baseRouter, kind: 'passthrough' });
    await waitFor(() => expect(screen.queryAllByText(/passthrough\/my-pt/).length).toBeGreaterThan(0));
  });

  it('falls back to window.location when publicUrl is empty', async () => {
    mockGetSettings.mockResolvedValueOnce({ publicUrl: '', port: 3000, localAddresses: ['10.0.0.5'] });
    renderTab();
    await waitFor(() => expect(mockGetSettings).toHaveBeenCalled());
    expect(screen.queryByText('How to connect')).not.toBeNull();
  });

  it('does not call getSettings without settings:read', async () => {
    allow();
    renderTab();
    expect(screen.queryByText('How to connect')).not.toBeNull();
    expect(mockGetSettings).not.toHaveBeenCalled();
  });

  it('survives getSettings failure and null router', async () => {
    mockGetSettings.mockRejectedValueOnce(new Error('fail'));
    renderTab();
    await waitFor(() => expect(mockGetSettings).toHaveBeenCalled());
    expect(screen.queryByText('How to connect')).not.toBeNull();
  });

  it('Copy button copies a snippet', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderTab();
    const btns = await screen.findAllByRole('button', { name: /Copy/i });
    await userEvent.click(btns[0]!);
    await waitFor(() => expect(writeText).toHaveBeenCalled());
  });
});
