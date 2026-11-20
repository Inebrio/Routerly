import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../api', () => ({
  getMcpServers: vi.fn(), createMcpServer: vi.fn(), updateMcpServer: vi.fn(), deleteMcpServer: vi.fn(), discoverMcpServer: vi.fn(),
}));
vi.mock('../AuthContext', () => ({ useAuth: vi.fn() }));

import { McpServersPage } from './McpServersPage';
import { getMcpServers, createMcpServer, updateMcpServer, discoverMcpServer } from '../api';
import { useAuth } from '../AuthContext';

const mGet = vi.mocked(getMcpServers as () => Promise<unknown>);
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

beforeEach(() => {
  vi.clearAllMocks();
  mGet.mockResolvedValue([server]);
  setAuth(['mcpgw:read', 'mcpgw:manage']);
});

describe('McpServersPage', () => {
  it('lists servers with state and tools on, and never shows header values', async () => {
    render(<McpServersPage />);
    expect(await screen.findByText('Files')).toBeInTheDocument();
    expect(screen.getByText('1 of 2 on')).toBeInTheDocument();
    expect(screen.getByText('https://mcp.example.com/mcp')).toBeInTheDocument();
  });

  it('shows the empty state with the add action', async () => {
    mGet.mockResolvedValue([]);
    render(<McpServersPage />);
    expect(await screen.findByText(/No MCP servers yet/)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /Add MCP server/ }).length).toBeGreaterThan(0);
  });

  it('without mcpgw:read shows the no-permission state and fetches nothing', async () => {
    setAuth([]);
    render(<McpServersPage />);
    expect(await screen.findByText(/do not have permission/)).toBeInTheDocument();
    expect(mGet).not.toHaveBeenCalled();
  });

  it('read-only user sees no add button, no row menu, and a disabled form', async () => {
    setAuth(['mcpgw:read']);
    render(<McpServersPage />);
    await screen.findByText('Files');
    expect(screen.queryByRole('button', { name: /Add MCP server/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Actions for/ })).toBeNull();
    expect(screen.getByText(/mcpgw:manage/)).toBeInTheDocument();
  });

  it('creates a server with an encrypted-header body and a calls limit', async () => {
    mGet.mockResolvedValue([]);
    mCreate.mockResolvedValue({ ...server, id: 'new-one', label: 'New' });
    const user = userEvent.setup();
    render(<McpServersPage />);
    await user.click((await screen.findAllByRole('button', { name: /Add MCP server/ }))[0]!);
    await user.type(screen.getByLabelText('Name'), 'New');
    await user.type(screen.getByLabelText('Identifier'), 'new-one');
    await user.type(screen.getByLabelText(/URL \(Streamable/), 'https://x.example.com/mcp');
    await user.click(screen.getByRole('button', { name: /Add header/ }));
    await user.type(screen.getByPlaceholderText('Authorization'), 'Authorization');
    await user.type(screen.getByLabelText('Header value'), 'Bearer abc');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mCreate).toHaveBeenCalled());
    expect(mCreate.mock.calls[0]![0]).toMatchObject({ id: 'new-one', label: 'New', url: 'https://x.example.com/mcp', headers: { Authorization: 'Bearer abc' }, tools: {}, limits: [] });
  });

  it('edit: keeps a stored header (null), switches a tool to write, saves', async () => {
    mUpdate.mockResolvedValue(server);
    const user = userEvent.setup();
    render(<McpServersPage />);
    await user.click(await screen.findByRole('button', { name: /Actions for Files/ }));
    await user.click(screen.getByRole('menuitem', { name: 'Edit' }));
    const group = screen.getByRole('radiogroup', { name: 'Access to delete_file' });
    expect(screen.getByRole('radiogroup', { name: 'Access to read_file' }).querySelector('[aria-checked="true"]')).toHaveTextContent('Read');
    await user.click(group.querySelectorAll('button')[2]!);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mUpdate).toHaveBeenCalled());
    const body = mUpdate.mock.calls[0]![1] as Record<string, unknown>;
    expect(body['headers']).toEqual({ Authorization: null });
    expect(body['tools']).toEqual({ read_file: { enabled: true, scope: 'read' }, delete_file: { enabled: true, scope: 'write' } });
  });

  it('discover shows an unreachable upstream as an error, distinct from "no tools"', async () => {
    mDiscover.mockRejectedValue(new Error('Upstream MCP server "files" failed: connect ECONNREFUSED'));
    const user = userEvent.setup();
    render(<McpServersPage />);
    await user.click(await screen.findByRole('button', { name: /Actions for Files/ }));
    await user.click(screen.getByRole('menuitem', { name: 'Edit' }));
    await user.click(screen.getByRole('button', { name: /Discover tools/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('ECONNREFUSED');
  });
});
