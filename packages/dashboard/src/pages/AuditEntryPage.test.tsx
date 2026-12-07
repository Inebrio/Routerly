import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { AuditEntryPage } from './AuditEntryPage';

vi.mock('../api', () => ({
  getAuditEntry: vi.fn(), getModels: vi.fn(), getRouters: vi.fn(), getProfiles: vi.fn(), getNotificationChannels: vi.fn(),
}));
let denied: string[] = [];
vi.mock('../AuthContext', () => ({ useAuth: () => ({ can: (p: string) => !denied.includes(p) }) }));

import { getAuditEntry, getModels, getRouters, getProfiles, getNotificationChannels } from '../api';
const entryApi = vi.mocked(getAuditEntry as (id: string) => Promise<unknown>);
const modelsApi = vi.mocked(getModels as () => Promise<unknown>);
const routersApi = vi.mocked(getRouters as () => Promise<unknown>);
const profilesApi = vi.mocked(getProfiles as () => Promise<unknown>);
const channelsApi = vi.mocked(getNotificationChannels as () => Promise<unknown>);
const http = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });

const routerChange = {
  id: 'e1', timestamp: '2026-12-01T10:00:00Z', userId: 'u1', email: 'alice@x.com', endpoint: 'PATCH /api/routers/r1',
  action: 'router:update', result: 'success',
  details: {
    id: 'r1', via: 'api_token', tokenId: 'tok1',
    changes: [
      { field: 'timeoutMs', before: 30000, after: 60000 },
      { field: 'models', before: [{ modelId: 'm1' }], after: [{ modelId: 'm1' }, { modelId: 'm2' }] },
      { field: 'policies', before: [{ type: 'health', enabled: true }], after: [{ type: 'health', enabled: false }] },
      { field: 'notifications', before: { channels: ['c1'] }, after: { channels: ['c1', 'c2'] } },
    ],
  },
  revert: { fields: [], skipped: [], requires: [] }, revertedBy: [],
};

function renderPage(id = 'e1') {
  return render(
    <MemoryRouter initialEntries={[`/dashboard/settings/audit/${id}`]}>
      <Routes>
        <Route path="/dashboard/settings/audit" element={<div>audit list</div>} />
        <Route path="/dashboard/settings/audit/:id" element={<AuditEntryPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  denied = [];
  vi.clearAllMocks();
  entryApi.mockResolvedValue(routerChange);
  modelsApi.mockResolvedValue([{ id: 'm1', name: 'GPT Fast' }, { id: 'm2', name: 'Claude Deep' }]);
  routersApi.mockResolvedValue([{ id: 'r1', name: 'Team router' }]);
  profilesApi.mockResolvedValue([]);
  channelsApi.mockResolvedValue([{ id: 'c1', name: 'Ops mail' }, { id: 'c2', name: 'Pager' }]);
});

describe('AuditEntryPage', () => {
  it('shows a router change as Field / Before / After in words, with who, from where and a link to the router', async () => {
    renderPage();
    expect(await screen.findByRole('heading', { name: 'Router changed' })).toBeInTheDocument();
    const list = await screen.findByTestId('config-change-list');
    expect(list).toHaveTextContent('Timeout');
    expect(list).toHaveTextContent('30 sec');
    expect(list).toHaveTextContent('1 min');
    expect(list).toHaveTextContent('GPT Fast, Claude Deep');
    expect(list).toHaveTextContent('Ops mail, Pager');
    expect(list).not.toHaveTextContent(/[{}[\]"]/);
    const facts = screen.getByTestId('audit-entry-facts');
    expect(facts).toHaveTextContent('alice@x.com');
    expect(facts).toHaveTextContent('API token');
    expect(facts).toHaveTextContent('tok1');
    expect(screen.getByRole('link', { name: 'Team router' })).toHaveAttribute('href', '/dashboard/routers/r1');
  });

  it('with audit:read only (viewer lists) asks for nothing it may not read and shows ids', async () => {
    denied = ['notification:write'];
    renderPage();
    const list = await screen.findByTestId('config-change-list');
    expect(list).toHaveTextContent('c1, c2');
    expect(channelsApi).not.toHaveBeenCalled();
    denied = ['notification:write', 'model:read', 'router:read', 'profiles:read'];
    vi.clearAllMocks(); entryApi.mockResolvedValue(routerChange);
    renderPage();
    await waitFor(() => expect(screen.getAllByTestId('config-change-list')[screen.getAllByTestId('config-change-list').length - 1]).toHaveTextContent('m1, m2'));
    expect(modelsApi).not.toHaveBeenCalled(); expect(routersApi).not.toHaveBeenCalled(); expect(profilesApi).not.toHaveBeenCalled();
  });

  it('marks a model that no longer exists as removed', async () => {
    modelsApi.mockResolvedValue([{ id: 'm1', name: 'GPT Fast' }]);
    renderPage();
    expect(await screen.findByTestId('config-change-list')).toHaveTextContent('m2 (removed)');
  });

  it('a read that fails leaves the ids, not an error page', async () => {
    modelsApi.mockRejectedValue(new Error('boom'));
    renderPage();
    expect(await screen.findByTestId('config-change-list')).toHaveTextContent('m1, m2');
    expect(screen.queryByTestId('audit-entry-error')).toBeNull();
  });

  it('says a save without changes changed nothing and offers no table', async () => {
    entryApi.mockResolvedValue({ ...routerChange, details: { id: 'r1', via: 'session' } });
    renderPage();
    expect(await screen.findByTestId('audit-entry-no-changes')).toHaveTextContent('nothing to compare');
    expect(screen.queryByTestId('config-change-list')).toBeNull();
    // The object is still linked; only the lists the change table needs are skipped.
    expect(screen.getByRole('link', { name: 'Team router' })).toHaveAttribute('href', '/dashboard/routers/r1');
    expect(modelsApi).not.toHaveBeenCalled();
    expect(channelsApi).not.toHaveBeenCalled();
  });

  it('links an undo to the entry it undid and an undone entry to its undo', async () => {
    entryApi.mockResolvedValue({ ...routerChange, details: { ...routerChange.details, revertOf: 'e0' }, revertedBy: ['e2abcdef012'] });
    renderPage();
    expect(await screen.findByRole('link', { name: 'Open the undone entry' })).toHaveAttribute('href', '/dashboard/settings/audit/e0');
    expect(screen.getByRole('link', { name: 'e2abcdef' })).toHaveAttribute('href', '/dashboard/settings/audit/e2abcdef012');
  });

  it('shows the not found state for an unknown id or a router out of scope (404)', async () => {
    entryApi.mockRejectedValue(http(404));
    renderPage('nope');
    expect(await screen.findByTestId('audit-entry-missing')).toHaveTextContent('nope');
  });

  it('shows the error with Retry that loads again', async () => {
    entryApi.mockRejectedValueOnce(new Error('server down'));
    renderPage();
    expect(await screen.findByTestId('audit-entry-error')).toHaveTextContent('server down');
    // A service error is not a missing entry: its own title, never «Entry not found».
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent("Couldn't load the audit entry");
    expect(screen.queryByText('Entry not found')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('config-change-list')).toBeInTheDocument();
  });

  it('without audit:read makes no request and says so', async () => {
    denied = ['audit:read'];
    renderPage();
    expect(await screen.findByTestId('audit-entry-no-permission')).toBeInTheDocument();
    expect(entryApi).not.toHaveBeenCalled();
  });

  it('Back returns to the audit log', async () => {
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: /Back to audit log/ }));
    expect(screen.getByText('audit list')).toBeInTheDocument();
  });

  it('a settings change links to the settings and an entry that is not a configuration write has no table', async () => {
    entryApi.mockResolvedValue({ ...routerChange, action: 'settings:update', details: { via: 'session', changes: [{ field: 'port', before: 3000, after: 3100 }] } });
    renderPage();
    expect(await screen.findByRole('link', { name: 'Settings' })).toHaveAttribute('href', '/dashboard/settings/general');
    expect(screen.getByTestId('config-change-list')).toHaveTextContent('Port');
    entryApi.mockResolvedValue({ ...routerChange, action: 'model:create', details: { id: 'm1' } });
    renderPage();
    await waitFor(() => expect(screen.getAllByTestId('audit-entry-facts').length).toBe(2));
    expect(screen.getAllByTestId('audit-entry-changes').length).toBe(1);
  });
});
