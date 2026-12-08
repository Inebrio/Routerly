import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { McpClientGuide } from './McpClientGuide';
import { getClients } from '../api';

vi.mock('../utils/clipboard', () => ({ writeToClipboard: vi.fn() }));
vi.mock('../api', () => ({ getClients: vi.fn() }));
const auth = vi.hoisted(() => ({ can: (_p: string): boolean => true }));
vi.mock('../AuthContext', () => ({ useAuth: () => auth }));

// ponytail: stub SearchableSelect as a plain <select> so selectOptions fires onChange
vi.mock('./SearchableSelect', () => ({
  SearchableSelect: ({ options, value, onChange, ariaLabel }: {
    options: { value: string; label: string }[];
    value: string;
    onChange: (v: string) => void;
    ariaLabel?: string;
  }) => (
    <select aria-label={ariaLabel} value={value} onChange={e => onChange(e.target.value)}>
      {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  ),
}));

const gatewayAt = (baseUrl: string) =>
  vi.mocked(getClients).mockResolvedValue({ enabled: true, clients: [{ baseUrl }], advertisedAddresses: [] } as never);
const renderGuide = (props: { token?: string; fixedClient?: string } = {}) =>
  render(<MemoryRouter><McpClientGuide token={props.token ?? 'sk-rt-mcp-live'} fixedClient={props.fixedClient} /></MemoryRouter>);

beforeEach(() => {
  auth.can = () => true;
  vi.mocked(getClients).mockResolvedValue({ enabled: true, clients: [{ baseUrl: 'https://gw.example.com/' }], advertisedAddresses: [] } as never);
});
afterEach(() => vi.clearAllMocks());

describe('McpClientGuide', () => {
  it('starts on the first MCP client, with the token and the configured address in the snippet', async () => {
    renderGuide();

    expect(await screen.findByText(/claude mcp add --transport http routerly https:\/\/gw\.example\.com\/mcp/)).toBeTruthy();
    expect(screen.getByText(/Bearer sk-rt-mcp-live/)).toBeTruthy();
    expect(screen.getByText(/~\/\.claude\.json/)).toBeTruthy();
  });

  it('offers every client whose MCP config was verified, and no other', () => {
    renderGuide();

    const options = Array.from(
      (screen.getByLabelText('MCP client') as HTMLSelectElement).options,
      o => o.value
    );
    expect(options).toEqual([
      'claude-code', 'claude-desktop', 'codex', 'chatgpt-desktop', 'opencode', 'openclaw', 'cursor', 'cline', 'zed',
    ]);
  });

  it('swaps snippet and hint when another client is picked', async () => {
    renderGuide();

    await userEvent.selectOptions(screen.getByLabelText('MCP client'), 'zed');

    expect(await screen.findByText(/context_servers/)).toBeTruthy();
    expect(screen.getByText(/alongside any other context server/)).toBeTruthy();
    expect(screen.queryByText(/claude mcp add/)).toBeNull();
  });

  it('chatgpt-desktop: the config.toml block with the static header, and the file it goes into', async () => {
    renderGuide();

    await userEvent.selectOptions(screen.getByLabelText('MCP client'), 'chatgpt-desktop');

    expect(await screen.findByText(/\[mcp_servers\.routerly\]/)).toBeTruthy();
    expect(screen.getByText(/Bearer sk-rt-mcp-live/)).toBeTruthy();
    expect(screen.getByText(/~\/\.codex\/config\.toml/)).toBeTruthy();
  });

  it('claude-desktop: the mcp-remote bridge snippet, and the hint that says so', async () => {
    renderGuide();

    await userEvent.selectOptions(screen.getByLabelText('MCP client'), 'claude-desktop');

    // The hint paragraph (unique text: "restart the app") must describe the bridge.
    const hint = await screen.findByText(/restart the app/);
    expect(hint.textContent).toContain('mcp-remote');
    expect(hint.textContent).not.toMatch(/spawns the CLI/i);
    expect(await screen.findByText(/Bearer sk-rt-mcp-live/)).toBeTruthy();
  });

  it('falls back to the browser origin only when the clients route does not answer', async () => {
    vi.mocked(getClients).mockRejectedValue(new Error('404'));
    render(<MemoryRouter><McpClientGuide token="sk-rt-mcp-live" /></MemoryRouter>);

    expect(await screen.findByText(new RegExp(`${window.location.origin}/mcp`))).toBeTruthy();
    // jsdom's origin is localhost: the address only works on this machine, so the notice says so (ROUT-1283).
    expect(screen.getByTestId('gateway-url-notice')).toBeTruthy();
  });

  it('a loopback address from the server brings the loopback notice; a local network one the local network notice', async () => {
    vi.mocked(getClients).mockResolvedValue({ enabled: true, clients: [{ baseUrl: 'http://localhost:3000' }], advertisedAddresses: [], baseUrlSource: 'publicUrl', baseUrlLoopback: true } as never);
    const { unmount } = render(<MemoryRouter><McpClientGuide token="t" /></MemoryRouter>);
    expect(await screen.findByTestId('gateway-url-notice')).toBeTruthy();
    unmount();
    vi.mocked(getClients).mockResolvedValue({ enabled: true, clients: [{ baseUrl: 'http://192.168.1.37:3000' }], advertisedAddresses: [], baseUrlSource: 'request', baseUrlLoopback: false } as never);
    render(<MemoryRouter><McpClientGuide token="t" /></MemoryRouter>);
    expect(await screen.findByText(/192\.168\.1\.37:3000\/mcp/)).toBeTruthy();
    expect(screen.getByTestId('gateway-url-notice').textContent).toMatch(/only works on your local network/);
  });

  describe('transport choice (ROUT-1286)', () => {
    it('defaults to Network (HTTP); Local (CLI) swaps snippet and hint', async () => {
      renderGuide();
      const group = await screen.findByRole('radiogroup', { name: 'Connection' });
      const http = screen.getByRole('radio', { name: 'Network (HTTP)' });
      expect(group.contains(http)).toBe(true);
      expect(http.getAttribute('aria-checked')).toBe('true');
      expect(await screen.findByText(/--transport http/)).toBeTruthy();

      await userEvent.click(screen.getByRole('radio', { name: 'Local (CLI)' }));

      expect(screen.getByRole('radio', { name: 'Local (CLI)' }).getAttribute('aria-checked')).toBe('true');
      expect(screen.getByText(/--transport stdio routerly --env ROUTERLY_MCP_TOKEN=sk-rt-mcp-live -- routerly mcp serve/)).toBeTruthy();
      expect(screen.getByText(/only on the machine where Routerly runs/)).toBeTruthy();
      expect(screen.getByText('which routerly')).toBeTruthy();
      expect(screen.queryByText(/~\/\.claude\.json/)).toBeNull();
    });

    it('is reachable from the keyboard', async () => {
      renderGuide();
      await screen.findByText(/--transport http/);
      // Tab reaches the chosen option, the arrows move the choice (shared SegmentedChoice).
      const http = screen.getByRole('radio', { name: 'Network (HTTP)' });
      expect(http.tabIndex).toBe(0);
      http.focus();
      await userEvent.keyboard('{ArrowRight}');
      const local = screen.getByRole('radio', { name: 'Local (CLI)' });
      expect(local.getAttribute('aria-checked')).toBe('true');
      expect(document.activeElement).toBe(local);
      expect(screen.getByText(/routerly mcp serve/)).toBeTruthy();
    });
  });

  describe('address notice (ROUT-1286)', () => {
    const notice = () => screen.queryByTestId('gateway-url-notice');

    it.each([
      ['http://localhost:3000', /only works on the machine running Routerly/],
      ['http://192.168.1.37:3000', /only works on your local network.*claude\.ai/],
      ['http://gw.example.com', /plain HTTP.*clear text/],
    ])('%s: warns over the network transport', async (url, text) => {
      gatewayAt(url);
      renderGuide();
      await waitFor(() => expect(notice()?.textContent).toMatch(text));
    });

    it('https public address: no notice', async () => {
      renderGuide();
      await screen.findByText(/--transport http/);
      expect(notice()).toBeNull();
    });

    it('Local (CLI): no notice, the address is not used', async () => {
      gatewayAt('http://192.168.1.37:3000');
      renderGuide();
      await waitFor(() => expect(notice()).not.toBeNull());
      await userEvent.click(screen.getByRole('radio', { name: 'Local (CLI)' }));
      expect(notice()).toBeNull();
    });

    it('links to Settings only with settings:write', async () => {
      gatewayAt('http://192.168.1.37:3000');
      renderGuide();
      const link = await screen.findByRole('link', { name: 'public URL' });
      expect(link.getAttribute('href')).toBe('/dashboard/settings/general');
    });

    it('without settings:write: no link, asks an administrator', async () => {
      auth.can = p => p !== 'settings:write';
      gatewayAt('http://192.168.1.37:3000');
      renderGuide();
      await waitFor(() => expect(notice()?.textContent).toMatch(/Ask an administrator/));
      expect(screen.queryByRole('link')).toBeNull();
    });
  });

  describe('fixed client (ConnectClientPage)', () => {
    it('shows that client only, with no client picker, and still the transport choice', async () => {
      renderGuide({ fixedClient: 'cursor' });
      expect(await screen.findByText(/"url": "https:\/\/gw\.example\.com\/mcp"/)).toBeTruthy();
      expect(screen.queryByLabelText('MCP client')).toBeNull();
      await userEvent.click(screen.getByRole('radio', { name: 'Local (CLI)' }));
      expect(screen.getByText(/"command": "routerly"/)).toBeTruthy();
    });

    it('leaves the loopback notice to the page, which already shows it', async () => {
      gatewayAt('http://localhost:3000');
      renderGuide({ fixedClient: 'cursor' });
      await screen.findByText(/localhost:3000\/mcp/);
      expect(screen.queryByTestId('gateway-url-notice')).toBeNull();
    });
  });
});
