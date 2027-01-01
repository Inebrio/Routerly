import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ProfileTokensTab } from './ProfileTokensTab';

vi.mock('../api', () => ({
  getMyAccessTokens: vi.fn(),
  getMyMcpTools: vi.fn(),
  deleteMyAccessToken: vi.fn(),
  getClients: vi.fn(async () => ({ enabled: true, clients: [{ baseUrl: 'https://gw.example.com' }], advertisedAddresses: [] })),
}));

vi.mock('../utils/clipboard', () => ({ writeToClipboard: vi.fn() }));

import { getMyAccessTokens, getMyMcpTools, deleteMyAccessToken } from '../api';
import { writeToClipboard } from '../utils/clipboard';

const mockGetTokens = vi.mocked(getMyAccessTokens as () => Promise<unknown>);
const mockGetTools = vi.mocked(getMyMcpTools as () => Promise<unknown>);
const mockDelete = vi.mocked(deleteMyAccessToken as (id: string) => Promise<unknown>);
const mockCopy = vi.mocked(writeToClipboard as (t: string) => Promise<void>);

const TOKEN = {
  id: 'tok-1',
  name: 'laptop',
  audience: 'mcp' as const,
  tokenSnippet: 'sk-rt-mcp-abc',
  createdAt: '2026-01-01T00:00:00.000Z',
  lastUsedAt: '2026-02-01T00:00:00.000Z',
  expiresAt: '2027-01-01T00:00:00.000Z',
};

const TOOL = {
  name: 'list_models',
  scope: 'read' as const,
  description: 'List the models in the catalog',
  sourceModule: 'catalog.registry',
  permission: 'model:read' as const,
  access: 'every-token' as const,
};

beforeEach(() => {
  mockGetTokens.mockResolvedValue([TOKEN]);
  mockGetTools.mockResolvedValue([TOOL]);
  mockCopy.mockResolvedValue(undefined);
});

afterEach(() => vi.clearAllMocks());

function renderAt() {
  return render(
    <MemoryRouter initialEntries={['/dashboard/profile/tokens']}>
      <Routes>
        <Route path="/dashboard/profile/tokens" element={<ProfileTokensTab />} />
        <Route path="/dashboard/profile/tokens/new" element={<div>new token page</div>} />
      </Routes>
    </MemoryRouter>
  );
}

async function renderTab() {
  renderAt();
  await waitFor(() => expect(screen.getByText('Access tokens')).toBeTruthy());
}

describe('ProfileTokensTab', () => {
  it('lists the tokens and the tools the caller can reach', async () => {
    await renderTab();

    expect(screen.getByText('laptop')).toBeTruthy();
    expect(screen.getByText('sk-rt-mcp-abc')).toBeTruthy();
    expect(screen.getByText('list_models')).toBeTruthy();
    expect(screen.getAllByText('model:read').length).toBeGreaterThan(0);
    expect(screen.getByText('catalog.registry')).toBeTruthy();
  });

  it('shows both empty states when the caller has neither tokens nor tools', async () => {
    mockGetTokens.mockResolvedValue([]);
    mockGetTools.mockResolvedValue([]);
    await renderTab();

    expect(screen.getByText(/No tokens yet/)).toBeTruthy();
    expect(screen.getByText(/Your role grants no MCP tool/)).toBeTruthy();
  });

  it('reports a failed load', async () => {
    mockGetTokens.mockRejectedValue(new Error('network down'));
    renderAt();

    await waitFor(() => expect(screen.getByText('network down')).toBeTruthy());
  });

  it('falls back to a generic message when the load throws a non-Error', async () => {
    mockGetTokens.mockRejectedValue('boom');
    renderAt();

    await waitFor(() => expect(screen.getByText('Failed to load your tokens')).toBeTruthy());
  });

  it('sends creation to its own page', async () => {
    await renderTab();

    await userEvent.click(screen.getByRole('button', { name: /New token/ }));

    await waitFor(() => expect(screen.getByText('new token page')).toBeTruthy());
  });

  it('revokes a token after confirmation', async () => {
    mockDelete.mockResolvedValue(undefined);
    await renderTab();

    await userEvent.click(screen.getByTitle('Revoke token'));
    expect(screen.getByText(/Revoke token "laptop"/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }));

    await waitFor(() => expect(mockDelete).toHaveBeenCalledWith('tok-1'));
    await waitFor(() => expect(screen.getByText(/No tokens yet/)).toBeTruthy());
  });

  it('keeps the token when the confirmation is cancelled', async () => {
    await renderTab();

    await userEvent.click(screen.getByTitle('Revoke token'));
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(mockDelete).not.toHaveBeenCalled();
    expect(screen.getByText('laptop')).toBeTruthy();
  });

  it('reports a failed revoke and keeps the token listed', async () => {
    mockDelete.mockRejectedValue(new Error('Token not found'));
    await renderTab();

    await userEvent.click(screen.getByTitle('Revoke token'));
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }));

    await waitFor(() => expect(screen.getByText('Token not found')).toBeTruthy());
    expect(screen.getByText('laptop')).toBeTruthy();
  });

  it('falls back to a generic message when the revoke throws a non-Error', async () => {
    mockDelete.mockRejectedValue('boom');
    await renderTab();

    await userEvent.click(screen.getByTitle('Revoke token'));
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }));

    await waitFor(() => expect(screen.getByText('Failed to revoke the token')).toBeTruthy());
  });

  it('tells apart "never used" and "no expiry", and shows the use and scope of each token', async () => {
    mockGetTokens.mockResolvedValue([
      { ...TOKEN, lastUsedAt: undefined, expiresAt: undefined },
      { ...TOKEN, id: 'tok-2', name: 'ci', audience: 'api' as const, permissions: ['model:read', 'router:read'] },
    ]);
    await renderTab();

    expect(screen.getByText('Never used')).toBeTruthy();
    expect(screen.getByText('No expiry')).toBeTruthy();
    expect(screen.getByText('MCP')).toBeTruthy();
    expect(screen.getByText('Management API and CLI')).toBeTruthy();
    expect(screen.getByText('All your permissions, read tools only')).toBeTruthy();
    expect(screen.getByText('2 permissions')).toBeTruthy();
    // The raw key never reaches the screen as content: only as the tooltip of the scope, in words.
    expect(screen.getByTitle(/Models – Read/)).toBeTruthy();
  });

  it('flags expired and soon-to-expire tokens in text, with a banner naming them', async () => {
    const day = 86_400_000;
    mockGetTokens.mockResolvedValue([
      { ...TOKEN, id: 'a', name: 'old', expiresAt: new Date(Date.now() - day).toISOString() },
      { ...TOKEN, id: 'b', name: 'soon', expiresAt: new Date(Date.now() + 2 * day).toISOString() },
      { ...TOKEN, id: 'c', name: 'fine', expiresAt: new Date(Date.now() + 60 * day).toISOString() },
    ]);
    await renderTab();

    expect(screen.getByText('Expired')).toBeTruthy();
    expect(screen.getByText('Expires soon')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toMatch(/2 token\(s\).*old, soon/);
  });

  it('wires a client with the placeholder token, with the transport choice in the guide and no separate bridge block', async () => {
    await renderTab();

    // The tab never holds a real token, so the guide ships the placeholder.
    expect(await screen.findByText(/Bearer <YOUR_MCP_TOKEN>/)).toBeTruthy();
    expect(screen.getByRole('radiogroup', { name: 'Connection' })).toBeTruthy();
    await waitFor(() => expect(screen.getByText('https://gw.example.com/mcp')).toBeTruthy());
    expect(screen.queryByText('routerly mcp serve')).toBeNull();
    expect(screen.queryByText(/ROUTERLY_MCP_STDIO/)).toBeNull();
  });

  it('says what an unscoped token kept from before the explicit-scope rule', async () => {
    mockGetTokens.mockResolvedValue([{ ...TOKEN, legacyWriteTools: ['create_router_token'] }]);
    await renderTab();

    expect(screen.getByText(/Can also create router tokens/)).toBeTruthy();
  });

  it('says which tokens can use each tool, and shows the effective list of the picked one', async () => {
    const WRITE = { ...TOOL, name: 'update_router_config', scope: 'write' as const, access: 'scoped-token' as const };
    mockGetTools.mockImplementation((async (id?: string) => (id ? [TOOL] : [TOOL, WRITE])) as never);
    await renderTab();

    expect(screen.getByText('Every MCP token')).toBeTruthy();
    expect(screen.getByText('Only tokens with the permission in their scope')).toBeTruthy();
    await userEvent.click(screen.getByRole('combobox', { name: 'Tools for' }));
    await userEvent.click(screen.getByRole('option', { name: 'laptop' }));

    await waitFor(() => expect(screen.queryByText('update_router_config')).toBeNull());
    expect(mockGetTools).toHaveBeenCalledWith('tok-1');
    expect(screen.getByText('list_models')).toBeTruthy();
    expect(screen.queryByText('Available to')).toBeNull();
  });

  it.each([
    // The sentence of a service error arrives already translated by `request()` of api.ts: the page shows it.
    [Object.assign(new Error('This MCP token has expired: it can no longer use any tool'), { code: 'token_expired' }), /This MCP token has expired/],
    [new Error('network down'), /network down/],
    ['boom', /Failed to load the tools of this token/],
  ])('shows why the list of a token cannot be read, never an empty one (%s)', async (failure, message) => {
    mockGetTools.mockImplementation((async (id?: string) => { if (id) throw failure; return [TOOL]; }) as never);
    await renderTab();

    await userEvent.click(screen.getByRole('combobox', { name: 'Tools for' }));
    await userEvent.click(screen.getByRole('option', { name: 'laptop' }));

    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(message));
    expect(screen.queryByText('list_models')).toBeNull();
  });

  it('has an empty state for a token that exposes nothing, and no selector without MCP tokens', async () => {
    mockGetTools.mockImplementation((async (id?: string) => (id ? [] : [TOOL])) as never);
    await renderTab();
    await userEvent.click(screen.getByRole('combobox', { name: 'Tools for' }));
    await userEvent.click(screen.getByRole('option', { name: 'laptop' }));
    await waitFor(() => expect(screen.getByText('This token exposes no tool.')).toBeTruthy());
  });

  it('offers no selector without MCP tokens', async () => {
    mockGetTokens.mockResolvedValue([{ ...TOKEN, audience: 'api' as const, permissions: ['model:read'] }]);
    await renderTab();
    expect(screen.queryByText('Tools for')).toBeNull();
  });
});
