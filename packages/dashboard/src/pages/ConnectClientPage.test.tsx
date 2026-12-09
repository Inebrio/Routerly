import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

vi.mock('../api', () => ({
  getClients: vi.fn(),
}));

let mockCan = true;
vi.mock('../AuthContext', () => ({ useAuth: () => ({ can: () => mockCan }) }));

import { ConnectClientPage } from './ConnectClientPage';
import { getClients } from '../api';
import { CLIENT_REGISTRY } from '@routerly/shared';
import { makeClients, apiError } from './connectFixtures';

const mockGetClients = vi.mocked(getClients);

function renderPage(id: string) {
  return render(
    <MemoryRouter initialEntries={[`/dashboard/connect/${id}`]}>
      <Routes>
        <Route path="/dashboard/connect/:id" element={<ConnectClientPage />} />
      </Routes>
    </MemoryRouter>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockCan = true;
});

describe('ConnectClientPage', () => {
  it('tells a Copilot user which file to edit and to restart the agent', async () => {
    const meta = CLIENT_REGISTRY.find(c => c.id === 'microsoft-copilot')!;
    mockGetClients.mockResolvedValue({ ...makeClients(), clients: [{ ...meta, modes: [...meta.modes], baseUrl: 'http://localhost:3000' }] });
    renderPage('microsoft-copilot');
    expect(await screen.findByText('tools/microsoft-copilot-agent/.env')).toBeInTheDocument();
    expect(screen.getByText(/Restart the agent/)).toBeInTheDocument();
  });

  it('warns when the address only works on this machine, not when it is a network one (ROUT-1283)', async () => {
    mockGetClients.mockResolvedValue({ ...makeClients(), baseUrlSource: 'publicUrl', baseUrlLoopback: true });
    const { unmount } = renderPage('claude-code');
    // One loopback notice for the page: the MCP guide leaves it to the page (ROUT-1286).
    await waitFor(() => expect(screen.getAllByTestId('gateway-url-notice')).toHaveLength(1));
    unmount();
    const res = makeClients();
    mockGetClients.mockResolvedValue({ ...res, baseUrlSource: 'request', baseUrlLoopback: false, clients: res.clients.map(c => ({ ...c, baseUrl: 'http://192.168.1.37:3000' })) });
    renderPage('claude-code');
    expect(await screen.findAllByText(/192\.168\.1\.37:3000/)).not.toHaveLength(0);
    // No loopback warning; only the MCP guide's local-network one (ROUT-1286), once.
    const notices = await screen.findAllByTestId('gateway-url-notice');
    expect(notices).toHaveLength(1);
    expect(notices[0]!.textContent).toMatch(/only works on your local network/);
  });

  it('shows a loading state while fetching', () => {
    mockGetClients.mockReturnValue(new Promise(() => {}));
    const { container } = renderPage('codex');
    expect(container.querySelector('.spinner')).toBeTruthy();
  });

  it('renders the client header with its support state and docs link', async () => {
    mockGetClients.mockResolvedValue(makeClients());
    renderPage('codex');
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Codex' })).toBeTruthy());
    expect(screen.getByText('CLI setup')).toBeTruthy();
    expect([...document.querySelectorAll('.badge-neutral')].map(b => b.textContent))
      .toEqual(['LLM', 'MCP']);
    expect(screen.getByRole('link', { name: /docs/i }).getAttribute('href'))
      .toBe('https://doc.routerly.ai/next/integrations/clients/codex');
  });

  it('offers the CLI command for an auto-configurable client, manual setup as the alternative', async () => {
    mockGetClients.mockResolvedValue(makeClients());
    renderPage('codex');
    await waitFor(() => expect(screen.getByText('routerly clients configure codex')).toBeTruthy());
    expect(screen.getByText('Fastest: one command')).toBeTruthy();
    expect(screen.getByText('Or set it up by hand')).toBeTruthy();
  });

  it('tells ChatGPT Desktop users that only the Codex mode is routed, and verifies with a Codex session', async () => {
    const data = makeClients();
    mockGetClients.mockResolvedValue({
      ...data,
      clients: [{ ...data.clients.find(c => c.id === 'codex')!, id: 'chatgpt-desktop', label: 'ChatGPT Desktop' }],
    });
    renderPage('chatgpt-desktop');
    await waitFor(() => expect(screen.getAllByRole('note').map(n => n.textContent).join('|')).toContain("Only the app's Codex mode"));
    expect(screen.getByText(/start a session in Codex mode/)).toBeTruthy();
  });

  it('hides the CLI command for a client configured by hand', async () => {
    mockGetClients.mockResolvedValue(makeClients());
    renderPage('cline');
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Cline' })).toBeTruthy());
    expect(screen.queryByText('routerly clients configure cline')).toBeNull();
    expect(screen.getByText('Set it up by hand')).toBeTruthy();
    expect(screen.getByText(/API Provider: OpenAI Compatible/)).toBeTruthy();
  });

  it('does not link to Usage without report:read', async () => {
    mockCan = false;
    mockGetClients.mockResolvedValue(makeClients());
    renderPage('cline');
    await waitFor(() => expect(screen.getByText('Check it worked')).toBeTruthy());
    expect(screen.queryByRole('link', { name: 'Usage' })).toBeNull();
  });

  it('closes with a way to check the connection', async () => {
    mockGetClients.mockResolvedValue(makeClients());
    renderPage('cline');
    await waitFor(() => expect(screen.getByText('Check it worked')).toBeTruthy());
    expect(screen.getByText('routerly clients doctor')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Usage' }).getAttribute('href')).toBe('/dashboard/usage');
  });

  it('renders the manual snippet with the token placeholder and a link to create one', async () => {
    mockGetClients.mockResolvedValue(makeClients());
    renderPage('codex');
    await waitFor(() => expect(screen.getAllByText(/sk-rt-YOUR_TOKEN/).length).toBeGreaterThan(0));
    expect(screen.getByRole('link', { name: /create one/i }).getAttribute('href'))
      .toBe('/dashboard/routers');
  });

  it('spells out the model to use, and the shared OpenAI-compatible shape', async () => {
    mockGetClients.mockResolvedValue(makeClients());
    const { unmount } = renderPage('cline');
    await waitFor(() => expect(screen.getByText(/hands the choice to Routerly/)).toBeTruthy());
    const line = screen.getByText(/hands the choice to Routerly/);
    expect(line.textContent).toContain('routerly/ada');
    expect(line.textContent).toContain('OpenAI compatible');
    unmount();

    // Claude Code speaks the Anthropic format, so the OpenAI note does not apply.
    renderPage('claude-code');
    await waitFor(() => expect(screen.getByText(/hands the choice to Routerly/)).toBeTruthy());
    expect(screen.getByText(/hands the choice to Routerly/).textContent).not.toContain('OpenAI compatible');
  });

  it('renders the MCP snippet only for a client that speaks MCP', async () => {
    mockGetClients.mockResolvedValue(makeClients());
    const { unmount } = renderPage('codex');
    await waitFor(() => expect(screen.getByText('MCP server')).toBeTruthy());
    // The snippet waits for the gateway address (spinner first).
    expect(await screen.findByText(/<YOUR_MCP_TOKEN>/)).toBeTruthy();
    // Same guide as the token pages, locked to this client: transport choice, no client picker.
    expect(screen.getByRole('radiogroup', { name: 'Connection' })).toBeTruthy();
    expect(screen.queryByLabelText('MCP client')).toBeNull();
    await userEvent.click(screen.getByRole('radio', { name: 'Local (CLI)' }));
    expect(screen.getByText(/codex mcp add routerly --env ROUTERLY_MCP_TOKEN=<YOUR_MCP_TOKEN> -- routerly mcp serve/)).toBeTruthy();
    unmount();

    renderPage('cline');
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Cline' })).toBeTruthy());
    expect(screen.queryByText('MCP server')).toBeNull();
  });

  it('copies a snippet to the clipboard', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true, writable: true });
    mockGetClients.mockResolvedValue(makeClients());
    renderPage('codex');
    await waitFor(() => expect(screen.getByText('routerly clients configure codex')).toBeTruthy());
    await userEvent.click(screen.getAllByRole('button', { name: /copy/i })[0]!);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('routerly clients configure codex'));
  });

  it('reports an unknown client id', async () => {
    mockGetClients.mockResolvedValue(makeClients());
    renderPage('nope');
    await waitFor(() => expect(screen.getByText(/No client named/)).toBeTruthy());
  });

  it('shows the load error on a 404 and never mentions modules', async () => {
    mockGetClients.mockRejectedValue(apiError('Not found', 404));
    renderPage('codex');
    await waitFor(() => expect(screen.getByText(/Not found/)).toBeTruthy());
    expect(screen.queryByText(/module/i)).toBeNull();
  });

  it('shows a generic error state on a non-404 failure', async () => {
    mockGetClients.mockRejectedValue(apiError('Internal Server Error', 500));
    renderPage('codex');
    await waitFor(() => expect(screen.getByText(/Internal Server Error/)).toBeTruthy());
  });
});
