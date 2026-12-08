import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { AuditEntryPage } from './AuditEntryPage';

vi.mock('../api', () => ({
  getAuditEntry: vi.fn(), getModels: vi.fn(), getRouters: vi.fn(), getProfiles: vi.fn(), getNotificationChannels: vi.fn(), revertAuditEntry: vi.fn(),
}));
let denied: string[] = [];
vi.mock('../AuthContext', () => ({ useAuth: () => ({ can: (p: string) => !denied.includes(p) }) }));

import { getAuditEntry, getModels, getRouters, getProfiles, getNotificationChannels, revertAuditEntry } from '../api';
const entryApi = vi.mocked(getAuditEntry as (id: string) => Promise<unknown>);
const modelsApi = vi.mocked(getModels as () => Promise<unknown>);
const routersApi = vi.mocked(getRouters as () => Promise<unknown>);
const profilesApi = vi.mocked(getProfiles as () => Promise<unknown>);
const channelsApi = vi.mocked(getNotificationChannels as () => Promise<unknown>);
const revertApi = vi.mocked(revertAuditEntry as (id: string, confirmDisableSecurity: boolean, confirmDataLoss?: boolean) => Promise<unknown>);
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

describe('AuditEntryPage: undo the change (ROUT-1232)', () => {
  const undoable = {
    ...routerChange,
    details: { ...routerChange.details, changes: [...routerChange.details.changes, { field: 'guardrails', redacted: true }] },
    revert: { fields: ['timeoutMs', 'models', 'policies', 'notifications'], skipped: [{ field: 'guardrails', reason: 'redacted' }], requires: ['router:write', 'notification:write'] },
    revertedBy: [],
  };
  const conflict = (fields: unknown[]) => Object.assign(new Error('The configuration changed after this entry'), { status: 409, code: 'config_change_conflict', fields });
  const undoButton = () => screen.findByRole('button', { name: 'Undo change' });

  beforeEach(() => { entryApi.mockResolvedValue(undoable); });

  it('admin: confirms the fields that go back and those that stay, then undoes, links the new entry and reloads', async () => {
    revertApi.mockResolvedValue({ revertOf: 'e1', changeId: 'e9', reverted: undoable.revert.fields, skipped: undoable.revert.skipped });
    renderPage();
    await userEvent.click(await undoButton());
    const dialog = screen.getByTestId('audit-undo-confirm');
    expect(dialog).toHaveTextContent('Timeout');
    expect(dialog).toHaveTextContent('Notification channels');
    expect(dialog).toHaveTextContent(/Stay as they are.*Guardrails/);
    expect(dialog).not.toHaveTextContent('Security');
    entryApi.mockResolvedValue({ ...undoable, revertedBy: ['e9'] });
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(revertApi).toHaveBeenCalledWith('e1', false, false);
    const notice = await screen.findByTestId('audit-undo-done');
    expect(notice).toHaveTextContent('Change undone');
    expect(screen.getByRole('link', { name: 'Open the new entry' })).toHaveAttribute('href', '/dashboard/settings/audit/e9');
    // Reloaded: the entry now says who undid it and offers no second undo.
    await waitFor(() => expect(screen.getByRole('link', { name: 'e9' })).toBeInTheDocument());
    expect(entryApi).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('button', { name: 'Undo change' })).toBeNull();
  });

  it('cancel in the dialog sends nothing', async () => {
    renderPage();
    await userEvent.click(await undoButton());
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByTestId('audit-undo-confirm')).toBeNull();
    expect(revertApi).not.toHaveBeenCalled();
  });

  it('viewer (no router:write): read only, no button, the missing permission is named and nothing is sent', async () => {
    denied = ['router:write', 'notification:write'];
    renderPage();
    const line = await screen.findByTestId('audit-undo-missing');
    expect(line).toHaveTextContent('Routers – Write');
    expect(screen.queryByRole('button', { name: 'Undo change' })).toBeNull();
    expect(revertApi).not.toHaveBeenCalled();
  });

  it('operator with a partial permission: has router:write but not optimizers:manage, so no button and the missing one is named', async () => {
    denied = ['optimizers:manage'];
    entryApi.mockResolvedValue({ ...undoable, revert: { ...undoable.revert, requires: ['router:write', 'optimizers:manage'] } });
    renderPage();
    const line = await screen.findByTestId('audit-undo-missing');
    expect(line).toHaveTextContent('Optimizers – Manage');
    expect(line).not.toHaveTextContent('Routers – Write');
    expect(screen.queryByRole('button', { name: 'Undo change' })).toBeNull();
  });

  it('an entry already undone, not revertible or without revertible fields offers no button', async () => {
    entryApi.mockResolvedValue({ ...undoable, revertedBy: ['e9'] });
    renderPage();
    expect(await screen.findByRole('link', { name: 'e9' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Undo change' })).toBeNull();
    expect(screen.queryByTestId('audit-undo-missing')).toBeNull();
    entryApi.mockResolvedValue({ ...undoable, revert: { fields: [], skipped: [], requires: [], reason: 'config_change_not_revertible', message: 'Every changed field is redacted or cannot be undone' } });
    renderPage();
    expect(await screen.findByTestId('audit-undo-unavailable')).toHaveTextContent('cannot be undone');
    expect(screen.queryByRole('button', { name: 'Undo change' })).toBeNull();
  });

  it('a page not refreshed: POST answers 409, the conflict is explained with Expected / Current, the object is linked and the page reloads', async () => {
    revertApi.mockRejectedValue(conflict([{ field: 'timeoutMs', expected: 60000, current: 90000 }]));
    renderPage();
    await userEvent.click(await undoButton());
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    const notice = await screen.findByTestId('audit-undo-conflict');
    expect(notice).toHaveTextContent('changed after this entry');
    expect(notice).toHaveTextContent('Expected');
    expect(notice).toHaveTextContent('Current');
    expect(notice).toHaveTextContent('1 min');
    expect(notice).toHaveTextContent('1.5 min');
    expect(notice).not.toHaveTextContent(/[{}[\]"]/);
    expect(notice.querySelector('a[href="/dashboard/routers/r1"]')).not.toBeNull();
    await waitFor(() => expect(entryApi).toHaveBeenCalledTimes(2));
    expect(await screen.findByTestId('audit-undo-conflict')).toBeInTheDocument();
  });

  it('409 on an object removed since says so instead of a table', async () => {
    revertApi.mockRejectedValue(conflict([{ field: '*', expected: null, current: null }]));
    renderPage();
    await userEvent.click(await undoButton());
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    const notice = await screen.findByTestId('audit-undo-conflict');
    expect(notice).toHaveTextContent('no longer exists');
    expect(notice.querySelector('[data-testid="config-change-list"]')).toBeNull();
  });

  it('422 and 403 are told in words, with the service text as detail; the button is busy while sending', async () => {
    let fail!: (e: unknown) => void;
    revertApi.mockImplementation(() => new Promise((_, rej) => { fail = rej; }));
    renderPage();
    await userEvent.click(await undoButton());
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await undoButton()).toBeDisabled();
    fail(Object.assign(new Error('Every changed field is redacted or cannot be undone'), { status: 422, code: 'config_change_not_revertible' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('This change cannot be undone');
    expect(screen.getByRole('alert')).toHaveTextContent('Every changed field is redacted');
    expect(await undoButton()).toBeEnabled();

    revertApi.mockRejectedValue(Object.assign(new Error('Forbidden'), { status: 403 }));
    await userEvent.click(await undoButton());
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent("You don't have the permission to undo this change"));

    revertApi.mockRejectedValue(Object.assign(new Error('Invalid models'), { status: 400, code: 'validation_failed' }));
    await userEvent.click(await undoButton());
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('no longer accepted: validation_failed'));
  });

  it('an undo that turns security off says so in the confirmation and sends confirmDisableSecurity', async () => {
    revertApi.mockResolvedValue({ revertOf: 'e1', reverted: ['securityEnabled'], skipped: [] });
    entryApi.mockResolvedValue({
      ...undoable,
      details: { id: 'r1', via: 'session', changes: [{ field: 'securityEnabled', before: false, after: true }] },
      revert: { fields: ['securityEnabled'], skipped: [], requires: ['router:write'] },
    });
    renderPage();
    await userEvent.click(await undoButton());
    expect(screen.getByTestId('audit-undo-security')).toHaveTextContent('turns security off');
    await userEvent.click(screen.getByRole('button', { name: 'Undo and turn security off' }));
    expect(revertApi).toHaveBeenCalledWith('e1', true, false);
    // A save that changed nothing new (no changeId): success without a link.
    expect(await screen.findByTestId('audit-undo-done')).toHaveTextContent('Change undone');
    expect(screen.queryByRole('link', { name: 'Open the new entry' })).toBeNull();
  });

  it('ROUT-1245 an undo that makes the retention stricter asks to confirm the data loss: Cancel sends nothing more, Confirm sends confirmDataLoss', async () => {
    const retentionUndo = {
      ...undoable, action: 'settings:update',
      details: { via: 'session', changes: [{ field: 'usageRetention', before: { maxAgeDays: 7 }, after: { maxAgeDays: 30 } }] },
      revert: { fields: ['usageRetention'], skipped: [], requires: ['settings:write'] },
    };
    entryApi.mockResolvedValue(retentionUndo);
    const refused = Object.assign(new Error('stricter'), { status: 422, code: 'data_loss_unconfirmed' });
    revertApi.mockRejectedValueOnce(refused).mockRejectedValueOnce(refused).mockResolvedValueOnce({ revertOf: 'e1', changeId: 'e9', reverted: ['usageRetention'], skipped: [] });
    renderPage();
    await userEvent.click(await undoButton());
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await screen.findByText(/stricter than the current one/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText(/stricter than the current one/)).toBeNull();
    expect(revertApi).toHaveBeenCalledTimes(1);

    await userEvent.click(await undoButton());
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Undo and delete records' }));
    expect(revertApi).toHaveBeenLastCalledWith('e1', false, true);
    expect(await screen.findByTestId('audit-undo-done')).toHaveTextContent('Change undone');
  });
});

// The dialog's confirm must never read like its Cancel (in Italian both would be «Annulla»).
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
it('in every language the undo confirm differs from Cancel', () => {
  const dir = join(__dirname, '../locales');
  for (const f of readdirSync(dir).filter(n => n.endsWith('.json'))) {
    const d = JSON.parse(readFileSync(join(dir, f), 'utf8'));
    expect(d.audit.undo.confirmButton.trim().toLowerCase(), f).not.toBe(d.common.cancel.trim().toLowerCase());
  }
});
