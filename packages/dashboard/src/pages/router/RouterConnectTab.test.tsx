import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route, Outlet } from 'react-router-dom';
import { RouterConnectTab } from './RouterConnectTab';

vi.mock('../../api', () => ({ getClients: vi.fn(), getSettings: vi.fn() }));
vi.mock('../../AuthContext', () => ({ useAuth: vi.fn() }));

import { getClients, getSettings } from '../../api';
import { useAuth } from '../../AuthContext';
const mockGetClients = vi.mocked(getClients as () => Promise<unknown>);
const allow = (...perms: string[]) =>
  vi.mocked(useAuth).mockReturnValue({ can: (p: string) => perms.includes(p) } as unknown as ReturnType<typeof useAuth>);
const clientsAt = (baseUrl: string, baseUrlSource: string, baseUrlLoopback: boolean) =>
  ({ enabled: true, clients: [{ baseUrl }], advertisedAddresses: [], baseUrlSource, baseUrlLoopback });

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
  mockGetClients.mockResolvedValue(clientsAt('https://api.example.com', 'publicUrl', false));
  allow();
});
afterEach(() => vi.clearAllMocks());

describe('RouterConnectTab (ROUT-840, ROUT-1283)', () => {
  it('shows SDK and curl snippets with the gateway address, needing no permission', async () => {
    renderTab();
    await waitFor(() => expect(screen.queryAllByText(/api\.example\.com/).length).toBeGreaterThan(0));
    expect(screen.queryByText('How to connect')).not.toBeNull();
    expect(screen.queryByText('OpenAI SDK')).not.toBeNull();
    expect(screen.queryByText('Anthropic SDK')).not.toBeNull();
    expect(screen.queryByText('curl')).not.toBeNull();
    // The Anthropic client appends /v1 itself.
    expect(screen.getByText(/from anthropic import Anthropic/).textContent).toContain('base_url="https://api.example.com"');
    // One source for every page: settings are not read any more, so no address list of container interfaces.
    expect(getSettings).not.toHaveBeenCalled();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByTestId('gateway-url-notice')).toBeNull();
  });

  it('passthrough router shows its own base URL', async () => {
    renderTab({ ...baseRouter, kind: 'passthrough' });
    await waitFor(() => expect(screen.queryAllByText(/api\.example\.com\/passthrough\/my-pt/).length).toBeGreaterThan(0));
  });

  it('without a Public URL uses the address the dashboard reached the server on', async () => {
    mockGetClients.mockResolvedValue(clientsAt('http://192.168.1.37:3000', 'request', false));
    renderTab();
    await waitFor(() => expect(screen.getByText(/from anthropic import Anthropic/).textContent).toContain('base_url="http://192.168.1.37:3000"'));
  });

  it('a loopback address brings the notice with the Settings link', async () => {
    allow('settings:write'); // the link is for who can change the Public URL (ROUT-1286)
    mockGetClients.mockResolvedValue(clientsAt('http://localhost:3000', 'publicUrl', true));
    renderTab();
    const notice = await screen.findByTestId('gateway-url-notice');
    expect(notice.querySelector('a')!.getAttribute('href')).toBe('/dashboard/settings/general');
  });

  it('survives a failing clients route (browser origin) and a null router', async () => {
    mockGetClients.mockRejectedValueOnce(new Error('fail'));
    renderTab();
    await waitFor(() => expect(screen.getByText(/from anthropic import Anthropic/).textContent).toContain(`base_url="${window.location.origin}"`));
    const { container } = renderTab(null);
    expect(container.textContent).toBe('');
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
