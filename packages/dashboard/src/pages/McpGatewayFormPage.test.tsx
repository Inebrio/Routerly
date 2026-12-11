import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';

vi.mock('../api', () => ({ getClients: vi.fn(async () => ({ enabled: true, clients: [{ baseUrl: 'http://192.168.1.37:3000' }], advertisedAddresses: [], baseUrlSource: 'request', baseUrlLoopback: false })), getMcpGateway: vi.fn(), getMcpServers: vi.fn(), createMcpGateway: vi.fn(), updateMcpGateway: vi.fn(), revokeMcpGatewaySecret: vi.fn() }));
vi.mock('../AuthContext', () => ({ useAuth: vi.fn() }));

import { McpGatewayFormPage, clientConfig, curlExample } from './McpGatewayFormPage';
import { getMcpGateway, getMcpServers, createMcpGateway, updateMcpGateway, revokeMcpGatewaySecret } from '../api';
import { useAuth } from '../AuthContext';

const m = <T extends (...a: never[]) => unknown>(f: T) => vi.mocked(f as unknown as (...a: unknown[]) => Promise<unknown>);
const server = {
  id: 'demo', label: 'Demo', url: 'http://localhost:4790/mcp', enabled: true, headerNames: [], timeoutMs: 30000, maxResponseBytes: 1e6, createdAt: 'x',
  tools: { echo: { enabled: true, scope: 'read' }, add: { enabled: false, scope: 'read' } },
  discovered: { at: 'x', tools: [{ name: 'echo', inputSchema: {} }, { name: 'add', inputSchema: {} }] },
};
const gateway = {
  id: 'main', label: 'Main', enabled: true, access: 'secrets', servers: ['demo'], exposes: { demo: ['echo'] }, createdAt: 'x', endpoint: 'http://rt/mcp/gateways/main',
  secrets: [
    { id: 's1', name: 'Claude Desktop', snippet: 'sk-rt-mcpgw-ab', createdAt: '2026-11-01T00:00:00Z', lastUsedAt: '2026-11-24T10:00:00Z' },
    { id: 's2', name: 'Vecchio', snippet: 'sk-rt-mcpgw-cd', createdAt: '2026-01-01T00:00:00Z', expiresAt: '2026-02-01T00:00:00Z' },
  ],
};

function setAuth(perms: string[]) {
  vi.mocked(useAuth).mockReturnValue({ can: (p: string) => perms.includes(p) } as unknown as ReturnType<typeof useAuth>);
}
function renderAt(path: string) {
  const router = createMemoryRouter([
    { path: '/dashboard/mcp', element: <p>LIST PAGE</p> },
    { path: '/dashboard/mcp/gateways/new', element: <McpGatewayFormPage /> },
    { path: '/dashboard/mcp/gateways/:id', element: <McpGatewayFormPage /> },
    { path: '/dashboard/mcp/gateways/:id/secrets/new', element: <p>NEW SECRET</p> },
  ], { initialEntries: [path] });
  render(<RouterProvider router={router} />);
  return router;
}

beforeEach(() => {
  vi.clearAllMocks();
  m(getMcpGateway).mockResolvedValue(gateway);
  m(getMcpServers).mockResolvedValue([server]);
  setAuth(['mcpgw:read', 'mcpgw:manage']);
});

describe('McpGatewayFormPage', () => {
  it('creates a gateway with secrets access by default, exposing only tools switched on at the server', async () => {
    m(createMcpGateway).mockResolvedValue({ ...gateway, secrets: [] });
    const user = userEvent.setup();
    const router = renderAt('/dashboard/mcp/gateways/new');
    await user.type(await screen.findByLabelText('Name'), 'Main');
    await user.type(screen.getByLabelText('Identifier'), 'main');
    await user.selectOptions(await screen.findByLabelText('Choose a service'), 'demo');
    await user.click(screen.getByRole('button', { name: /Add service/ }));
    expect(await screen.findByLabelText(/demo__add/)).toBeDisabled();
    expect(screen.getByText('off at the server')).toBeInTheDocument();
    await user.click(screen.getByLabelText(/demo__echo/));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/dashboard/mcp/gateways/main'));
    const body = vi.mocked(createMcpGateway).mock.calls[0]![0];
    expect(body).toMatchObject({ id: 'main', access: 'secrets', servers: ['demo'], exposes: { demo: ['echo'] } });
    expect(body).not.toHaveProperty('confirmOpen');
  });

  it('lists only member services; Remove asks first and drops its tools; Add brings a service back', async () => {
    m(updateMcpGateway).mockResolvedValue(gateway);
    m(getMcpServers).mockResolvedValue([server, { ...server, id: 'other', label: 'Other' }]);
    const user = userEvent.setup();
    renderAt('/dashboard/mcp/gateways/main');
    await screen.findByLabelText(/demo__echo/);
    expect(screen.queryByLabelText(/other__/)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Remove' }));
    expect(screen.getByText(/Remove demo from this gateway\?/)).toBeInTheDocument();
    await user.click(screen.getAllByRole('button', { name: 'Remove' }).pop()!);
    expect(screen.queryByLabelText(/demo__echo/)).toBeNull();
    expect(screen.getByText(/No services in this gateway yet/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('LIST PAGE');
    expect(vi.mocked(updateMcpGateway).mock.calls[0]![1]).toMatchObject({ servers: [], exposes: {} });
  });

  it('without mcpgw:manage there is no Add or Remove', async () => {
    setAuth(['mcpgw:read']);
    renderAt('/dashboard/mcp/gateways/main');
    await screen.findByLabelText(/demo__echo/);
    expect(screen.queryByRole('button', { name: /Add service/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull();
  });

  it('open access is never implied: choosing it asks first, shows a fixed warning, and sends the confirmation', async () => {
    m(updateMcpGateway).mockResolvedValue(gateway);
    const user = userEvent.setup();
    renderAt('/dashboard/mcp/gateways/main');
    await screen.findByRole('heading', { name: 'Gateway: Main' });
    await user.click(screen.getByRole('radio', { name: 'Open' }));
    expect(screen.getByText(/Make this gateway open\?/)).toBeInTheDocument();
    await user.click(screen.getAllByRole('button', { name: 'Cancel' }).pop()!);
    expect(screen.getByRole('radio', { name: 'With secrets' })).toHaveAttribute('aria-checked', 'true');
    await user.click(screen.getByRole('radio', { name: 'Open' }));
    await user.click(screen.getByRole('button', { name: 'Make it open' }));
    expect(screen.getByRole('alert')).toHaveTextContent('anyone who can reach this endpoint');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('LIST PAGE');
    expect(vi.mocked(updateMcpGateway).mock.calls[0]![1]).toMatchObject({ access: 'open', confirmOpen: true });
  });

  it('lists the secrets without any value, marks an expired one, and revokes after confirmation', async () => {
    m(revokeMcpGatewaySecret).mockResolvedValue(undefined);
    const user = userEvent.setup();
    renderAt('/dashboard/mcp/gateways/main');
    expect(await screen.findByText('Claude Desktop')).toBeInTheDocument();
    expect(screen.getByText('Expired')).toBeInTheDocument();
    expect(screen.getByText('never used')).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/sk-rt-mcpgw-[0-9a-f]{20}/);
    await user.click(screen.getByRole('button', { name: /Revoke Claude Desktop/ }));
    expect(screen.getByText(/Clients using it are refused from the next request/)).toBeInTheDocument();
    await user.click(screen.getAllByRole('button', { name: 'Revoke' }).pop()!);
    await waitFor(() => expect(revokeMcpGatewaySecret).toHaveBeenCalledWith('main', 's1'));
    await waitFor(() => expect(screen.queryByText('Claude Desktop')).toBeNull());
  });

  it('a user without mcpgw:manage sees the form locked with the reason, no add/revoke/save', async () => {
    setAuth(['mcpgw:read']);
    renderAt('/dashboard/mcp/gateways/main');
    expect(await screen.findByLabelText('Name')).toBeDisabled();
    expect(screen.getByRole('note')).toHaveTextContent('mcpgw:manage');
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(screen.queryByRole('link', { name: /Add secret/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Revoke/ })).toBeNull();
  });

  it('connect section: endpoint, client configuration and curl with a placeholder, never a real secret', async () => {
    renderAt('/dashboard/mcp/gateways/main');
    const section = (await screen.findByRole('heading', { name: 'Connect a client' })).closest('.form-section') as HTMLElement;
    expect(within(section).getAllByText(/\/mcp\/gateways\/main/).length).toBeGreaterThan(0);
    // The one gateway address of the dashboard (GET /api/clients), not the browser origin (ROUT-1283).
    expect(within(section).getAllByText(/http:\/\/192\.168\.1\.37:3000\/mcp\/gateways\/main/).length).toBeGreaterThan(0);
    expect(section.textContent).toContain('<your secret>');
  });

  it('a stale exposed tool (removed upstream) is shown as no longer offered', async () => {
    m(getMcpGateway).mockResolvedValue({ ...gateway, exposes: { demo: ['echo', 'gone'] } });
    renderAt('/dashboard/mcp/gateways/main');
    expect(await screen.findByText(/no longer offered by the server/)).toBeInTheDocument();
  });

  it('snippets carry the endpoint and the secret in the Authorization header', () => {
    expect(JSON.parse(clientConfig('http://x/mcp/gateways/g', 'S'))).toEqual({ mcpServers: { routerly: { url: 'http://x/mcp/gateways/g', headers: { Authorization: 'Bearer S' } } } });
    expect(curlExample('http://x/mcp/gateways/g', 'S', 'demo__echo')).toContain('"name":"demo__echo"');
    expect(JSON.parse(clientConfig('http://x/mcp/gateways/g', ''))).toEqual({ mcpServers: { routerly: { url: 'http://x/mcp/gateways/g' } } });
    expect(curlExample('http://x/mcp/gateways/g', '')).not.toContain('Authorization');
  });
});
