import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';

vi.mock('../api', () => ({ getMcpServer: vi.fn(), createMcpServer: vi.fn(), updateMcpServer: vi.fn(), discoverMcpServer: vi.fn() }));
vi.mock('../AuthContext', () => ({ useAuth: vi.fn() }));

import { McpServerFormPage } from './McpServerFormPage';
import { getMcpServer, createMcpServer, updateMcpServer, discoverMcpServer } from '../api';
import { useAuth } from '../AuthContext';

const mGet = vi.mocked(getMcpServer as (...a: unknown[]) => Promise<unknown>);
const mCreate = vi.mocked(createMcpServer as (...a: unknown[]) => Promise<unknown>);
const mUpdate = vi.mocked(updateMcpServer as (...a: unknown[]) => Promise<unknown>);
const mDiscover = vi.mocked(discoverMcpServer as (...a: unknown[]) => Promise<unknown>);

const server = {
  id: 'files', label: 'Files', url: 'https://mcp.example.com/mcp', enabled: true, headerNames: ['Authorization'],
  allowPrivateNetwork: false, timeoutMs: 30000, maxResponseBytes: 1e6, createdAt: 'x',
  tools: { read_file: { enabled: true, scope: 'read' } },
  discovered: { at: 'x', tools: [{ name: 'read_file', description: 'Read a file', inputSchema: {} }, { name: 'delete_file', inputSchema: {} }] },
};

function setAuth(perms: string[]) {
  vi.mocked(useAuth).mockReturnValue({ can: (p: string) => perms.includes(p) } as unknown as ReturnType<typeof useAuth>);
}
// useBlocker (unsaved changes) needs a data router.
function renderAt(path: string) {
  const router = createMemoryRouter([
    { path: '/dashboard/settings/mcp-servers', element: <p>LIST PAGE</p> },
    { path: '/dashboard/settings/mcp-servers/new', element: <McpServerFormPage /> },
    { path: '/dashboard/settings/mcp-servers/:id', element: <McpServerFormPage /> },
  ], { initialEntries: [path] });
  render(<RouterProvider router={router} />);
  return router;
}

beforeEach(() => {
  vi.clearAllMocks();
  mGet.mockResolvedValue(server);
  setAuth(['mcpgw:read', 'mcpgw:manage']);
});

describe('McpServerFormPage', () => {
  it('creates a server with the header and no tools, then opens its page to discover tools', async () => {
    mCreate.mockResolvedValue({ ...server, id: 'new-one', label: 'New', discovered: undefined, tools: {} });
    const user = userEvent.setup();
    const router = renderAt('/dashboard/settings/mcp-servers/new');
    await user.type(await screen.findByLabelText('Name'), 'New');
    await user.type(screen.getByLabelText('Identifier'), 'new-one');
    await user.type(screen.getByLabelText(/URL \(Streamable/), 'https://x.example.com/mcp');
    await user.click(screen.getByRole('button', { name: /Add header/ }));
    await user.type(screen.getByPlaceholderText('Authorization'), 'Authorization');
    await user.type(screen.getByLabelText('Header value'), 'Bearer abc');
    expect(screen.queryByRole('button', { name: /Discover tools/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/dashboard/settings/mcp-servers/new-one'));
    expect(mCreate.mock.calls[0]![0]).toMatchObject({ id: 'new-one', label: 'New', url: 'https://x.example.com/mcp', headers: { Authorization: 'Bearer abc' }, tools: {}, limits: [] });
    expect(screen.queryByText('Unsaved Changes')).toBeNull();
  });

  it('edit: keeps a stored header (null), switches a tool to write, saves and goes back to the list', async () => {
    mUpdate.mockResolvedValue(server);
    const user = userEvent.setup();
    renderAt('/dashboard/settings/mcp-servers/files');
    expect(await screen.findByRole('heading', { name: 'MCP server: Files' })).toBeInTheDocument();
    expect(mGet).toHaveBeenCalledWith('files');
    expect(screen.getByRole('radiogroup', { name: 'Access to read_file' }).querySelector('[aria-checked="true"]')).toHaveTextContent('Read');
    await user.click(screen.getByRole('radiogroup', { name: 'Access to delete_file' }).querySelectorAll('button')[2]!);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('LIST PAGE')).toBeInTheDocument();
    const body = mUpdate.mock.calls[0]![1] as Record<string, unknown>;
    expect(body['headers']).toEqual({ Authorization: null });
    expect(body['tools']).toEqual({ read_file: { enabled: true, scope: 'read' }, delete_file: { enabled: true, scope: 'write' } });
  });

  it('leaving with unsaved changes asks first; Stay keeps the page', async () => {
    const user = userEvent.setup();
    renderAt('/dashboard/settings/mcp-servers/files');
    await user.type(await screen.findByLabelText('Name'), ' 2');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByText('Unsaved Changes')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Stay' }));
    expect(screen.getByLabelText('Name')).toHaveValue('Files 2');
    await user.click(screen.getByRole('button', { name: /Back to MCP servers/ }));
    await user.click(await screen.findByRole('button', { name: 'Leave anyway' }));
    expect(await screen.findByText('LIST PAGE')).toBeInTheDocument();
  });

  it('discover shows an unreachable upstream as an error, distinct from "no tools"', async () => {
    mDiscover.mockRejectedValue(new Error('Upstream MCP server "files" failed: connect ECONNREFUSED'));
    const user = userEvent.setup();
    renderAt('/dashboard/settings/mcp-servers/files');
    await user.click(await screen.findByRole('button', { name: /Discover tools/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('ECONNREFUSED');
    expect(screen.queryByText('The server offers no tools.')).toBeNull();
  });

  it('an unknown server shows the real error and the way back', async () => {
    mGet.mockRejectedValue(new Error('MCP server "nope" not found'));
    renderAt('/dashboard/settings/mcp-servers/nope');
    expect(await screen.findByRole('alert')).toHaveTextContent('MCP server "nope" not found');
    expect(screen.getByRole('button', { name: /Back to MCP servers/ })).toBeInTheDocument();
  });

  it('read-only user sees disabled fields, no save and no discover', async () => {
    setAuth(['mcpgw:read']);
    renderAt('/dashboard/settings/mcp-servers/files');
    expect(await screen.findByLabelText('Name')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Discover tools/ })).toBeNull();
    expect(screen.getByText(/mcpgw:manage/)).toBeInTheDocument();
  });
});
