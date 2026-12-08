import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { TokenNewPage } from './TokenNewPage';

vi.mock('../api', () => ({
  createMyAccessToken: vi.fn(), getMe: vi.fn(),
  getClients: vi.fn(async () => ({ enabled: true, clients: [{ baseUrl: 'https://gw.example.com' }], advertisedAddresses: [] })),
}));
vi.mock('../utils/clipboard', () => ({ writeToClipboard: vi.fn() }));

import { createMyAccessToken, getMe } from '../api';
import { writeToClipboard } from '../utils/clipboard';

const mockCreate = vi.mocked(createMyAccessToken as (...a: unknown[]) => Promise<unknown>);
const mockMe = vi.mocked(getMe as () => Promise<unknown>);
const mockCopy = vi.mocked(writeToClipboard as (t: string) => Promise<void>);

const CREATED = { id: 'tok-2', name: 'desktop', audience: 'mcp', tokenSnippet: 'sk-rt-mcp-raw', createdAt: '2026-01-01T00:00:00.000Z', token: 'sk-rt-mcp-raw-value' };

beforeEach(() => {
  mockCreate.mockResolvedValue(CREATED);
  mockMe.mockResolvedValue({ permissions: ['model:read', 'model:write', 'router:read'] });
  mockCopy.mockResolvedValue(undefined);
});
afterEach(() => vi.clearAllMocks());

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/dashboard/profile/tokens/new']}>
      <Routes>
        <Route path="/dashboard/profile/tokens/new" element={<TokenNewPage />} />
        <Route path="/dashboard/profile/tokens" element={<div>tokens tab</div>} />
      </Routes>
    </MemoryRouter>
  );
}

const pickMcp = () => userEvent.click(screen.getByRole('radio', { name: /^MCP/ }));
const submit = () => userEvent.click(screen.getByRole('button', { name: 'Create token' }));

describe('TokenNewPage', () => {
  it('defaults to an API token: expiry mandatory and prefilled, scope needed before submit', async () => {
    renderPage();
    await userEvent.type(screen.getByLabelText('Name'), 'ci');
    expect((screen.getByLabelText(/Expires on/) as HTMLInputElement).value).not.toBe('');
    expect((screen.getByRole('button', { name: 'Create token' }) as HTMLButtonElement).disabled).toBe(true);

    await waitFor(() => expect(screen.getByLabelText('Models – Read')).toBeTruthy());
    await userEvent.click(screen.getByLabelText('Models – Read'));
    await submit();

    await waitFor(() => expect(mockCreate).toHaveBeenCalled());
    const body = mockCreate.mock.calls[0]![0] as Record<string, unknown>;
    expect(body).toMatchObject({ name: 'ci', audience: 'api', permissions: ['model:read'] });
    expect(body['expiresAt']).toMatch(/T23:59:59\.000Z$/);
  });

  it('offers permissions by name, grouped by area, with read-only and all presets', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByTestId('perm-area-model')).toBeTruthy());
    expect(screen.queryByText('model:read')).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Read only' }));
    expect((screen.getByLabelText('Models – Read') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText('Models – Write') as HTMLInputElement).checked).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: 'All my permissions' }));
    expect((screen.getByLabelText('Models – Write') as HTMLInputElement).checked).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect((screen.getByLabelText('Models – Read') as HTMLInputElement).checked).toBe(false);
  });

  it('says so when the role has no permission to give', async () => {
    mockMe.mockResolvedValue({ permissions: [] });
    renderPage();
    await waitFor(() => expect(screen.getByText(/no permission to give/)).toBeTruthy());
  });

  it('an MCP token has an optional expiry and no scope by default; the value is revealed once and wires a client', async () => {
    renderPage();
    await pickMcp();
    expect((screen.getByLabelText(/Expires on/) as HTMLInputElement).value).toBe('');
    await userEvent.type(screen.getByLabelText('Name'), 'desktop');
    await submit();

    await waitFor(() => expect(screen.getByText('sk-rt-mcp-raw-value')).toBeTruthy());
    expect(mockCreate).toHaveBeenCalledWith({ name: 'desktop', audience: 'mcp' });
    expect(screen.getByText(/Bearer sk-rt-mcp-raw-value/)).toBeTruthy();
    // One guide with the transport choice; the separate stdio bridge block is gone (ROUT-1286).
    expect(screen.getByRole('radiogroup', { name: 'Connection' })).toBeTruthy();
    expect(screen.queryByText('routerly mcp serve')).toBeNull();
    expect(screen.queryByLabelText('Name')).toBeNull();
  });

  it('an MCP token can be limited to some permissions', async () => {
    renderPage();
    await pickMcp();
    await userEvent.type(screen.getByLabelText('Name'), 'ro');
    await userEvent.click(screen.getByLabelText('Limit to some of my permissions'));
    expect((screen.getByRole('button', { name: 'Create token' }) as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(await screen.findByRole('button', { name: 'Read only' }));
    await submit();
    await waitFor(() => expect(mockCreate).toHaveBeenCalledWith({ name: 'ro', audience: 'mcp', permissions: ['model:read', 'router:read'] }));
  });

  it('shows the CLI login line for an API token once created', async () => {
    mockCreate.mockResolvedValue({ ...CREATED, audience: 'api', token: 'sk-rt-api-value' });
    renderPage();
    await userEvent.type(screen.getByLabelText('Name'), 'ci');
    await userEvent.click(await screen.findByRole('button', { name: 'Read only' }));
    await submit();
    await waitFor(() => expect(screen.getByText('routerly auth login --url https://gw.example.com --token sk-rt-api-value')).toBeTruthy());
  });

  it('translates a service error by its code and keeps the form', async () => {
    mockCreate.mockRejectedValue(Object.assign(new Error('Cannot grant permissions you do not hold'), { code: 'token_scope_exceeds_owner' }));
    renderPage();
    await userEvent.type(screen.getByLabelText('Name'), 'ci');
    await userEvent.click(await screen.findByRole('button', { name: 'Read only' }));
    await submit();
    await waitFor(() => expect(screen.getByText('You can only grant permissions you hold yourself.')).toBeTruthy());
    expect(screen.getByLabelText('Name')).toBeTruthy();
  });

  it('falls back to the service message for an unknown code, and goes back on cancel', async () => {
    mockCreate.mockRejectedValue(new Error('boom'));
    renderPage();
    await userEvent.type(screen.getByLabelText('Name'), 'ci');
    await userEvent.click(await screen.findByRole('button', { name: 'Read only' }));
    await submit();
    await waitFor(() => expect(screen.getByText('boom')).toBeTruthy());
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByText('tokens tab')).toBeTruthy();
  });
});
