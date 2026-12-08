import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { McpClientGuide } from './McpClientGuide';
import { getClients } from '../api';

vi.mock('../utils/clipboard', () => ({ writeToClipboard: vi.fn() }));
vi.mock('../api', () => ({ getClients: vi.fn() }));
vi.mock('../AuthContext', () => ({ useAuth: () => ({ can: () => true }) }));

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

beforeEach(() => {
  vi.mocked(getClients).mockResolvedValue({ enabled: true, clients: [{ baseUrl: 'https://gw.example.com/' }], advertisedAddresses: [] } as never);
});
afterEach(() => vi.clearAllMocks());

describe('McpClientGuide', () => {
  it('starts on the first MCP client, with the token and the configured address in the snippet', async () => {
    render(<McpClientGuide token="sk-rt-mcp-live" />);

    expect(await screen.findByText(/claude mcp add --transport http routerly https:\/\/gw\.example\.com\/mcp/)).toBeTruthy();
    expect(screen.getByText(/Bearer sk-rt-mcp-live/)).toBeTruthy();
    expect(screen.getByText(/~\/\.claude\.json/)).toBeTruthy();
  });

  it('offers every client whose MCP config was verified, and no other', () => {
    render(<McpClientGuide token="sk-rt-mcp-live" />);

    const options = Array.from(
      (screen.getByLabelText('MCP client') as HTMLSelectElement).options,
      o => o.value
    );
    expect(options).toEqual([
      'claude-code', 'claude-desktop', 'codex', 'chatgpt-desktop', 'opencode', 'openclaw', 'cursor', 'cline', 'zed',
    ]);
  });

  it('swaps snippet and hint when another client is picked', async () => {
    render(<McpClientGuide token="sk-rt-mcp-live" />);

    await userEvent.selectOptions(screen.getByLabelText('MCP client'), 'zed');

    expect(await screen.findByText(/context_servers/)).toBeTruthy();
    expect(screen.getByText(/alongside any other context server/)).toBeTruthy();
    expect(screen.queryByText(/claude mcp add/)).toBeNull();
  });

  it('chatgpt-desktop: the config.toml block with the static header, and the file it goes into', async () => {
    render(<McpClientGuide token="sk-rt-mcp-live" />);

    await userEvent.selectOptions(screen.getByLabelText('MCP client'), 'chatgpt-desktop');

    expect(await screen.findByText(/\[mcp_servers\.routerly\]/)).toBeTruthy();
    expect(screen.getByText(/Bearer sk-rt-mcp-live/)).toBeTruthy();
    expect(screen.getByText(/~\/\.codex\/config\.toml/)).toBeTruthy();
  });

  it('claude-desktop: the mcp-remote bridge snippet, and the hint that says so', async () => {
    render(<McpClientGuide token="sk-rt-mcp-live" />);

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

  it('a loopback address from the server brings the notice; a network one does not', async () => {
    vi.mocked(getClients).mockResolvedValue({ enabled: true, clients: [{ baseUrl: 'http://localhost:3000' }], advertisedAddresses: [], baseUrlSource: 'publicUrl', baseUrlLoopback: true } as never);
    const { unmount } = render(<MemoryRouter><McpClientGuide token="t" /></MemoryRouter>);
    expect(await screen.findByTestId('gateway-url-notice')).toBeTruthy();
    unmount();
    vi.mocked(getClients).mockResolvedValue({ enabled: true, clients: [{ baseUrl: 'http://192.168.1.37:3000' }], advertisedAddresses: [], baseUrlSource: 'request', baseUrlLoopback: false } as never);
    render(<MemoryRouter><McpClientGuide token="t" /></MemoryRouter>);
    expect(await screen.findByText(/192\.168\.1\.37:3000\/mcp/)).toBeTruthy();
    expect(screen.queryByTestId('gateway-url-notice')).toBeNull();
  });
});
