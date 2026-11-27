import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';

vi.mock('../api', () => ({ getMcpGateways: vi.fn(), updateMcpGateway: vi.fn(), deleteMcpGateway: vi.fn(), getMcpServers: vi.fn(), updateMcpServer: vi.fn(), deleteMcpServer: vi.fn() }));
vi.mock('../AuthContext', () => ({ useAuth: vi.fn() }));

import { McpPage, McpGuard } from './McpPage';
import { getMcpGateways, getMcpServers, deleteMcpGateway } from '../api';
import { useAuth } from '../AuthContext';

const gws = [
  { id: 'main', label: 'Main', enabled: true, access: 'secrets', exposes: { demo: ['echo'] }, secrets: [{ id: 's' }], createdAt: 'x', endpoint: 'e' },
  { id: 'public', label: 'Public', enabled: true, access: 'open', exposes: { demo: ['echo', 'add'] }, secrets: [], createdAt: 'x', endpoint: 'e' },
];
const setAuth = (perms: string[]) => vi.mocked(useAuth).mockReturnValue({ can: (p: string) => perms.includes(p) } as unknown as ReturnType<typeof useAuth>);
function renderAt(path: string) {
  const router = createMemoryRouter([
    { path: '/dashboard/overview', element: <p>OVERVIEW</p> },
    { path: '/dashboard/mcp', element: <McpGuard />, children: [{ index: true, element: <McpPage /> }, { path: 'servers', element: <McpPage /> }, { path: 'gateways/:id', element: <p>GATEWAY PAGE</p> }] },
  ], { initialEntries: [path] });
  render(<RouterProvider router={router} />);
  return router;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getMcpGateways as () => Promise<unknown>).mockResolvedValue(gws);
  vi.mocked(getMcpServers as () => Promise<unknown>).mockResolvedValue([]);
  setAuth(['mcpgw:read', 'mcpgw:manage']);
});

describe('MCP gateway section', () => {
  it('without mcpgw:read the route sends the user home', async () => {
    setAuth(['model:read']);
    renderAt('/dashboard/mcp');
    expect(await screen.findByText('OVERVIEW')).toBeInTheDocument();
    expect(getMcpGateways).not.toHaveBeenCalled();
  });

  it('lists gateways; the open one is marked with text, not only a colour; a row opens its page', async () => {
    const user = userEvent.setup();
    const router = renderAt('/dashboard/mcp');
    expect(await screen.findByText('Public')).toBeInTheDocument();
    expect(screen.getByText('Open')).toBeInTheDocument();
    expect(screen.getByText('With secrets')).toBeInTheDocument();
    expect(screen.getByText('not needed')).toBeInTheDocument();
    await user.click(screen.getByText('Main'));
    expect(router.state.location.pathname).toBe('/dashboard/mcp/gateways/main');
  });

  it('the second tab shows the connected servers (MCP services)', async () => {
    const user = userEvent.setup();
    renderAt('/dashboard/mcp');
    await screen.findByText('Public');
    await user.click(screen.getByRole('tab', { name: 'MCP services' }));
    expect(await screen.findByText(/No MCP servers yet/)).toBeInTheDocument();
  });

  it('read-only: no add, no delete, no on/off; only view buttons', async () => {
    setAuth(['mcpgw:read']);
    renderAt('/dashboard/mcp');
    await screen.findByText('Public');
    expect(screen.queryByRole('link', { name: /Add gateway/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Delete/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Turn o/ })).toBeNull();
    expect(screen.getAllByRole('link', { name: /View/ })).toHaveLength(2);
  });

  it('delete asks first and then removes the row', async () => {
    vi.mocked(deleteMcpGateway as (...a: unknown[]) => Promise<unknown>).mockResolvedValue(undefined);
    const user = userEvent.setup();
    renderAt('/dashboard/mcp');
    await user.click(await screen.findByRole('button', { name: 'Delete Main' }));
    await user.click(screen.getAllByRole('button', { name: 'Delete' }).pop()!);
    await waitFor(() => expect(deleteMcpGateway).toHaveBeenCalledWith('main'));
    await waitFor(() => expect(screen.queryByText('Main')).toBeNull());
  });
});
