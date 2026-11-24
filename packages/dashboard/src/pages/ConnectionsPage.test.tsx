import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

vi.mock('../api', () => ({
  getConnections: vi.fn(),
  deleteConnection: vi.fn(),
  updateConnection: vi.fn(),
  getModels: vi.fn(),
  getProviders: vi.fn(),
  deleteModels: vi.fn(),
  getModelUsages: vi.fn(),
  testModel: vi.fn(),
  getProviderHealth: vi.fn(),
  getUsage: vi.fn(),
  syncConnection: vi.fn(),
  setModelsEnabled: vi.fn(),
  runModelConformance: vi.fn(),
  testModels: vi.fn(),
  testConnectionModels: vi.fn(),
  importCatalogModels: vi.fn(),
  getConnectionModels: vi.fn(),
  getConnectionCatalog: vi.fn(),
}));

const mockNavigate = vi.fn();
vi.mock('react-router-dom', async (importActual) => {
  const actual = await importActual<typeof import('react-router-dom')>();
  return { ...actual, useNavigate: () => mockNavigate };
});

vi.mock('../AuthContext', () => ({ useAuth: vi.fn() }));

vi.mock('../components/ConfirmDialog', () => ({
  ConfirmDialog: ({ message, onConfirm, onCancel }: { message: string; onConfirm: () => void; onCancel: () => void }) => (
    <div data-testid="confirm-dialog">
      <span>{message}</span>
      <button onClick={onConfirm}>Confirm</button>
      <button onClick={onCancel}>Cancel</button>
    </div>
  ),
}));

import { ConnectionsPage } from './ConnectionsPage';
import { ConnectionDetailPage } from './ConnectionDetailPage';
import { getConnectionModels, getConnectionCatalog, getConnections, deleteConnection, updateConnection, getModels, getProviders, getProviderHealth, getUsage, syncConnection, setModelsEnabled, deleteModels, getModelUsages, runModelConformance } from '../api';
import { useAuth } from '../AuthContext';

const mockGetConnections = vi.mocked(getConnections as () => Promise<unknown>);
const mockDeleteConnection = vi.mocked(deleteConnection as (...a: unknown[]) => Promise<unknown>);
const mockUpdateConnection = vi.mocked(updateConnection as (...a: unknown[]) => Promise<unknown>);
const mockGetModels = vi.mocked(getModels as () => Promise<unknown>);
const mockGetProviders = vi.mocked(getProviders as () => Promise<unknown>);
const mockGetHealth = vi.mocked(getProviderHealth as () => Promise<unknown>);
const mockSyncConnection = vi.mocked(syncConnection as (id: string) => Promise<unknown>);
const mockSetEnabled = vi.mocked(setModelsEnabled as (...a: unknown[]) => Promise<unknown>);
const mockDeleteModel = vi.mocked(deleteModels as (...a: unknown[]) => Promise<unknown>);
const mockGetModelUsages = vi.mocked(getModelUsages as (...a: unknown[]) => Promise<unknown>);
const mockConformance = vi.mocked(runModelConformance as (...a: unknown[]) => Promise<unknown>);
const mockGetUsage = vi.mocked(getUsage as (...a: unknown[]) => Promise<unknown>);
const mockUseAuth = vi.mocked(useAuth);

const asRole = (perms: string[] | 'all') => mockUseAuth.mockReturnValue({
  user: { id: 'u1', email: 'u@test.com', role: 'member' },
  isLoading: false, login: vi.fn(), loginDirect: vi.fn(), logout: vi.fn(), updateUser: vi.fn(),
  can: vi.fn((p: string) => perms === 'all' || perms.includes(p)),
});

const makeConnection = (o: Record<string, unknown> = {}) => ({
  id: 'c1', providerId: 'openai', label: 'My OpenAI', endpoint: 'https://api.openai.com/v1', enabled: true, catalogSync: true, ...o,
});
const model = (id: string, connectionId?: string, o: Record<string, unknown> = {}) => ({
  id, name: id, provider: 'openai', endpoint: '', connectionId, cost: { inputPerMillion: 1, outputPerMillion: 2 }, contextWindow: 128000, ...o,
});

const renderList = () => render(<MemoryRouter><ConnectionsPage /></MemoryRouter>);
const renderDetail = (id = 'c1') => render(
  <MemoryRouter initialEntries={[`/dashboard/connections/${id}`]}>
    <Routes><Route path="/dashboard/connections/:id" element={<ConnectionDetailPage />} /></Routes>
  </MemoryRouter>,
);

beforeEach(() => {
  mockDeleteModel.mockImplementation(async (ids: unknown) => ({ deleted: ids, detached: [] }));
  mockGetModelUsages.mockResolvedValue([]);
  vi.mocked(getConnectionModels as () => Promise<unknown>).mockResolvedValue({ models: [], source: 'upstream' });
  vi.mocked(getConnectionCatalog as () => Promise<unknown>).mockResolvedValue([]);
  mockGetConnections.mockResolvedValue([]);
  mockGetModels.mockResolvedValue([]);
  mockGetProviders.mockResolvedValue({ openai: { endpoint: 'x', models: [{ id: 'gpt-a', verified: { at: '2026-11-24', how: ['call', 'type', 'price'] } }] }, custom: { endpoint: '', models: [] } });
  mockGetHealth.mockResolvedValue({ providers: [] });
  mockGetUsage.mockResolvedValue({ byModel: {} });
  mockDeleteConnection.mockResolvedValue(undefined);
  asRole('all');
});
afterEach(() => vi.clearAllMocks());

describe('ConnectionsPage (ROUT-835): list of pages, visible actions', () => {
  beforeEach(() => {
    mockGetConnections.mockResolvedValue([makeConnection({ providerName: undefined }), makeConnection({ id: 'c2', label: 'Off one', enabled: false, providerId: 'custom', providerName: 'Groq' })]);
    mockGetModels.mockResolvedValue([
      model('a', 'c1', { isNew: true, enabled: false }), model('b', 'c1', { unavailable: 'removed' }), model('lonely'),
    ]);
  });

  it('denies without connections:read and fetches nothing', async () => {
    asRole([]);
    renderList();
    await waitFor(() => expect(screen.queryByText(/don't have permission/i)).not.toBeNull());
    expect(mockGetConnections).not.toHaveBeenCalled();
  });

  it('shows the empty state', async () => {
    mockGetConnections.mockResolvedValue([]);
    renderList();
    await waitFor(() => expect(screen.queryByText(/no connections/i)).not.toBeNull());
  });

  it('shows an error when loading fails', async () => {
    mockGetConnections.mockRejectedValue(new Error('boom'));
    renderList();
    await waitFor(() => expect(screen.queryByText('boom')).not.toBeNull());
  });

  it('each row links to its own page; no accordion, no ⋯ menu, no drawer', async () => {
    renderList();
    const link = await screen.findByRole('link', { name: 'My OpenAI' });
    expect(link.getAttribute('href')).toBe('/dashboard/connections/c1');
    expect(document.querySelector('button[aria-expanded]')).toBeNull();
    expect(document.querySelector('.action-menu, .drawer')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Actions for/ })).toBeNull();
    await waitFor(() => expect(screen.getByText(/2 models/)).not.toBeNull());
    // Models column: total, enabled, new to enable (never a health label such as «No data»).
    expect(screen.getByText(/1 new to enable/)).not.toBeNull();
    expect(screen.getByText(/Enabled: 0|0 enabled/i)).not.toBeNull();
    expect(screen.queryByText(/No data/i)).toBeNull();
  });

  it('ROUT-861: custom provider is one badge «Custom · name», usage header carries unit and period', async () => {
    renderList();
    await screen.findByRole('link', { name: 'My OpenAI' });
    const badge = document.querySelector('.badge-custom');
    expect(badge?.textContent).toMatch(/ · Groq$/);
    expect(document.querySelectorAll('td .badge + span').length).toBe(0);
    const usage = [...document.querySelectorAll('th')].find(th => /Calls · Month/i.test(th.textContent ?? ''));
    expect(usage?.getAttribute('title')).toMatch(/start of the current month/i);
  });

  it('primary actions are visible buttons or links to dedicated pages', async () => {
    renderList();
    expect((await screen.findByRole('link', { name: 'Edit My OpenAI' })).getAttribute('href')).toBe('/dashboard/connections/c1/edit');
    expect(screen.getByRole('link', { name: /Add connection/i }).getAttribute('href')).toBe('/dashboard/connections/new');
    expect(screen.getByRole('button', { name: 'Disable connection My OpenAI' })).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Enable connection Off one' })).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Remove My OpenAI' })).not.toBeNull();
  });

  it('ROUT-861: standard table with headers, row click and Enter open the connection, sorting, monthly usage', async () => {
    mockGetUsage.mockResolvedValue({ byModel: { a: { calls: 5 }, b: { calls: 7 } } });
    renderList();
    await screen.findByRole('link', { name: 'My OpenAI' });
    const heads = Array.from(document.querySelectorAll('table')[0]!.querySelectorAll('th')).map(h => h.textContent);
    expect(heads).toEqual(['Name', 'Type', 'Endpoint', 'Models', 'Calls · month', 'Status', '']);
    const row = screen.getByRole('link', { name: 'My OpenAI' }).closest('tr') as HTMLElement;
    await waitFor(() => expect(within(row).getByText('12')).not.toBeNull());
    await userEvent.click(row);
    expect(mockNavigate).toHaveBeenCalledWith('/dashboard/connections/c1');
    mockNavigate.mockClear();
    row.focus();
    await userEvent.keyboard('{Enter}');
    expect(mockNavigate).toHaveBeenCalledWith('/dashboard/connections/c1');
    // an action in the row does not open it
    mockNavigate.mockClear();
    await userEvent.click(screen.getByRole('button', { name: 'Remove My OpenAI' }));
    expect(mockNavigate).not.toHaveBeenCalled();
    await userEvent.click(screen.getByText('Cancel'));
    // sort by name descending
    await userEvent.click(within(document.querySelectorAll('table')[0] as HTMLElement).getByRole('columnheader', { name: 'Name' }));
    const names = () => within(document.querySelectorAll('table')[0] as HTMLElement).getAllByRole('row').slice(1).map(r => within(r).getAllByRole('link')[0]?.textContent);
    expect(names()).toEqual(['Off one', 'My OpenAI']);
  });

  it('enables/disables a connection from the row', async () => {
    mockUpdateConnection.mockResolvedValue({ ...makeConnection(), enabled: false });
    renderList();
    await userEvent.click(await screen.findByRole('button', { name: 'Disable connection My OpenAI' }));
    // ROUT-861: the effect is explained and nothing happens until confirmed
    expect(screen.getByText(/All its models stop being used/)).not.toBeNull();
    expect(mockUpdateConnection).not.toHaveBeenCalled();
    await userEvent.click(screen.getByText('Confirm'));
    await waitFor(() => expect(mockUpdateConnection).toHaveBeenCalledWith('c1', { enabled: false }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Enable connection My OpenAI' })).not.toBeNull());
  });

  it('removes after confirming; cancel does nothing; failure is shown', async () => {
    renderList();
    await userEvent.click(await screen.findByRole('button', { name: 'Remove My OpenAI' }));
    await userEvent.click(screen.getByText('Cancel'));
    expect(mockDeleteConnection).not.toHaveBeenCalled();
    mockDeleteConnection.mockRejectedValueOnce(new Error('in use by 2 models'));
    await userEvent.click(screen.getByRole('button', { name: 'Remove My OpenAI' }));
    await userEvent.click(screen.getByText('Confirm'));
    await waitFor(() => expect(screen.queryByText('in use by 2 models')).not.toBeNull());
    await userEvent.click(screen.getByRole('button', { name: 'Remove My OpenAI' }));
    await userEvent.click(screen.getByText('Confirm'));
    await waitFor(() => expect(screen.queryByRole('link', { name: 'My OpenAI' })).toBeNull());
  });

  it('without connections:manage: no add/edit/toggle/remove, only the link to the page', async () => {
    asRole(['connections:read', 'model:read']);
    renderList();
    await screen.findByRole('link', { name: 'My OpenAI' });
    expect(screen.queryByRole('link', { name: /Edit My OpenAI/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Remove|Disable|Enable/ })).toBeNull();
    expect(screen.queryByRole('link', { name: /Add connection/i })).toBeNull();
  });

  it('without model:read models are not fetched', async () => {
    asRole(['connections:read']);
    renderList();
    await screen.findByRole('link', { name: 'My OpenAI' });
    expect(mockGetModels).not.toHaveBeenCalled();
    expect(screen.queryByText(/Models without a connection/)).toBeNull();
  });

  it('filters by label and by model id; empty state when nothing matches', async () => {
    renderList();
    await screen.findByRole('link', { name: 'Off one' });
    const box = screen.getByRole('searchbox');
    await userEvent.type(box, 'off');
    expect(screen.queryByRole('link', { name: 'My OpenAI' })).toBeNull();
    await userEvent.clear(box);
    await waitFor(() => expect(screen.getByText(/2 models/)).not.toBeNull());
    await userEvent.type(box, 'a');
    await userEvent.clear(box);
    await userEvent.type(box, 'zzz');
    expect(screen.queryByText(/No connection or model matches/)).not.toBeNull();
  });

  it('ROUT-861: the Models column never shows the health label (e.g. «No data»)', async () => {
    mockGetHealth.mockResolvedValue({ providers: [{ modelId: 'a', status: 'degraded' }, { modelId: 'b', status: 'nodata' }] });
    renderList();
    await screen.findByText(/1 new to enable/);
    expect(screen.queryByText(/Degraded|No data/)).toBeNull();
  });

  it('tells the user when models or health fail to load', async () => {
    mockGetModels.mockRejectedValue(new Error('x'));
    renderList();
    await waitFor(() => expect(screen.queryByRole('alert')?.textContent).toContain('could not be loaded'));
    expect(screen.getByRole('link', { name: 'My OpenAI' })).not.toBeNull();
  });

  it('models without a connection: visible actions, edit goes to the model page', async () => {
    renderList();
    await screen.findByText(/Models without a connection \(1\)/);
    expect(screen.getByRole('link', { name: 'Edit lonely' }).getAttribute('href')).toBe('/dashboard/models/lonely?from=connection');
    expect(screen.getByRole('button', { name: 'Test lonely' })).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Disable lonely' })).not.toBeNull();
  });
});

describe('ConnectionDetailPage (ROUT-835): connection and models on their own page', () => {
  beforeEach(() => {
    mockGetConnections.mockResolvedValue([makeConnection(), makeConnection({ id: 'c2', label: 'Other' })]);
    mockGetModels.mockResolvedValue([
      model('gpt-a', 'c1'), model('gpt-new', 'c1', { isNew: true }), model('off', 'c1', { enabled: false }), model('elsewhere', 'c2'),
    ]);
  });

  it('shows the connection and only its models, with counts', async () => {
    renderDetail();
    expect(await screen.findByRole('heading', { name: 'My OpenAI' })).not.toBeNull();
    await waitFor(() => expect(screen.getByText('gpt-a')).not.toBeNull());
    expect(screen.queryByText('elsewhere')).toBeNull();
    expect(screen.getByText(/3 models/)).not.toBeNull();
    expect(document.querySelector('.action-menu, .drawer, button[aria-expanded]')).toBeNull();
  });

  it('every action is visible; edit/add/import go to dedicated pages with the way back', async () => {
    // A provider whose list cannot be read keeps the catalog import as the way in.
    vi.mocked(getConnectionModels as () => Promise<unknown>).mockRejectedValue(Object.assign(new Error('no list'), { code: 'connection_listing_unsupported' }));
    renderDetail();
    await screen.findByText('gpt-a');
    expect(screen.getByRole('link', { name: 'Edit' }).getAttribute('href')).toBe('/dashboard/connections/c1/edit');
    expect(screen.getByRole('link', { name: /Add model/ }).getAttribute('href')).toBe('/dashboard/models/new?connection=c1&from=connection');
    await waitFor(() => expect(screen.queryByRole('link', { name: /Import from the catalog/ })).not.toBeNull());
    expect(screen.getByRole('link', { name: /Import from the catalog/ }).getAttribute('href')).toBe('/dashboard/models/discover?connection=c1');
    expect(screen.getByRole('button', { name: /Sync/ })).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Disable connection' })).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Remove' })).not.toBeNull();
    expect(screen.getByRole('link', { name: 'Edit gpt-a' }).getAttribute('href')).toBe('/dashboard/models/gpt-a?from=connection&connection=c1');
    expect(screen.getByRole('link', { name: /Back to Connections/ }).getAttribute('href')).toBe('/dashboard/connections');
  });

  it('catalog with no verified model for the provider: no import, the notice says so and points to Add model (ROUT-870)', async () => {
    mockGetProviders.mockResolvedValue({ openai: { endpoint: 'x', models: [{ id: 'gpt-a' }, { id: 'gpt-b', verified: { at: '2026-11-24', how: ['call', 'type'] } }] } });
    renderDetail();
    const note = await screen.findByRole('note');
    await waitFor(() => expect(note.textContent).toMatch(/no verified models for (OpenAI|openai)/));
    expect(note.textContent).toContain('Add model');
    expect(screen.queryByRole('link', { name: /Import from the catalog/ })).toBeNull();
  });

  it('verified catalog: the notice gives the date of the last verification (ROUT-870)', async () => {
    renderDetail();
    const note = await screen.findByRole('note');
    await waitFor(() => expect(note.textContent).toContain('lists only verified models'));
    expect(note.textContent).not.toContain('—');
  });

  it('lists what the provider offers beside the added models: unusable kinds without Add or Test, catalog ones with Add', async () => {
    vi.mocked(getConnectionModels as () => Promise<unknown>).mockResolvedValue({ source: 'upstream', models: [
      { id: 'gpt-a', kind: 'unknown', inCatalog: true, configured: true, instanceId: 'gpt-a' },
      { id: 'gpt-fresh', kind: 'unknown', inCatalog: true, configured: false },
      { id: 'gpt-realtime-2', kind: 'realtime', inCatalog: true, configured: false },
      { id: 'weird-model', kind: 'unknown', inCatalog: false, configured: false },
    ] });
    vi.mocked(getConnectionCatalog as () => Promise<unknown>).mockResolvedValue([
      { id: 'gpt-fresh', pricing: { inputPer1kTokens: 0.003, outputPer1kTokens: 0.015 }, contextWindow: 200000, present: false },
    ]);
    renderDetail();
    await screen.findByText('gpt-fresh');
    expect(screen.getAllByText('Offered, not added').length).toBe(3 - 1); // fresh + weird; realtime is "not usable"
    expect(screen.getByRole('button', { name: 'Add gpt-fresh' })).not.toBeNull();
    expect(screen.getByText('$15')).not.toBeNull(); // price from the catalog entry, per million
    expect(screen.getByRole('link', { name: 'Add from the form weird-model' }).getAttribute('href')).toBe('/dashboard/models/new?connection=c1&modelId=weird-model&from=connection');
    expect(screen.queryByRole('button', { name: 'Test gpt-realtime-2' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add gpt-realtime-2' })).toBeNull();
    expect(screen.getByText('Not usable by routers: Realtime')).not.toBeNull();
    expect(screen.queryByRole('link', { name: /Import from the catalog/ })).toBeNull();
  });

  it('bulk bar offers Add only when a selected offered row can be added from the catalog', async () => {
    vi.mocked(getConnectionModels as () => Promise<unknown>).mockResolvedValue({ source: 'upstream', models: [
      { id: 'gpt-fresh', kind: 'chat', inCatalog: true, configured: false },
      { id: 'gpt-realtime-2', kind: 'realtime', inCatalog: true, configured: false },
      { id: 'weird-model', kind: 'unknown', inCatalog: false, configured: false },
    ] });
    vi.mocked(getConnectionCatalog as () => Promise<unknown>).mockResolvedValue([]);
    renderDetail();
    await screen.findByText('gpt-fresh');
    await userEvent.click(screen.getByLabelText('Select gpt-realtime-2'));
    await userEvent.click(screen.getByLabelText('Select weird-model'));
    expect(within(screen.getByRole('toolbar')).queryByRole('button', { name: 'Add' })).toBeNull();
    await userEvent.click(screen.getByLabelText('Select gpt-fresh'));
    expect(within(screen.getByRole('toolbar')).getByRole('button', { name: 'Add' })).not.toBeNull();
  });

  it('shows why the provider list is missing, never as "nothing offered"', async () => {
    vi.mocked(getConnectionModels as () => Promise<unknown>).mockRejectedValue(new Error('The upstream rejected the connection\'s key (HTTP 401)'));
    renderDetail();
    await screen.findByText('gpt-a');
    await waitFor(() => expect(screen.getByText(/model list is not available: The upstream rejected/)).not.toBeNull());
  });

  it('toggles and removes a model from its row', async () => {
    mockSetEnabled.mockResolvedValue({ models: [model('off', 'c1', { enabled: true })] });
    renderDetail();
    await screen.findByText('off');
    await userEvent.click(screen.getByRole('button', { name: 'Enable off' }));
    await waitFor(() => expect(mockSetEnabled).toHaveBeenCalledWith(['off'], true));
    await userEvent.click(screen.getByRole('button', { name: 'Remove gpt-a' }));
    await userEvent.click(screen.getByText('Confirm'));
    await waitFor(() => expect(mockDeleteModel).toHaveBeenCalledWith(['gpt-a'], false));
    await waitFor(() => expect(screen.queryByText('gpt-a')).toBeNull());
  });

  it('clone and conformance check are on the model row (ROUT-839)', async () => {
    mockConformance.mockResolvedValue({ status: 'conformant', verifiedAt: '2026-11-22T10:00:00Z', cases: [] });
    renderDetail();
    await screen.findByText('gpt-a');
    expect(screen.getByRole('link', { name: 'Clone gpt-a' }).getAttribute('href')).toBe('/dashboard/models/new?clone=gpt-a&from=connection&connection=c1');
    expect(screen.getAllByText('Unverified').length).toBeGreaterThan(0);
    await userEvent.click(screen.getByRole('button', { name: 'Run conformance check gpt-a' }));
    await waitFor(() => expect(mockConformance).toHaveBeenCalledWith('gpt-a'));
    await waitFor(() => expect(screen.getByText(/^Conformant /)).not.toBeNull());
  });

  it('shows the conformance error on the row', async () => {
    mockConformance.mockRejectedValue(new Error('boom'));
    renderDetail();
    await userEvent.click(await screen.findByRole('button', { name: 'Run conformance check gpt-a' }));
    await waitFor(() => expect(screen.getByText(/gpt-a: boom/)).not.toBeNull());
  });

  it('without model:write: no clone, no conformance check', async () => {
    asRole(['connections:read', 'model:read']);
    renderDetail();
    await screen.findByText('gpt-a');
    expect(screen.queryByRole('link', { name: /Clone/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /conformance/ })).toBeNull();
  });

  it('disables the connection', async () => {
    mockUpdateConnection.mockResolvedValue({ ...makeConnection(), enabled: false });
    renderDetail();
    await userEvent.click(await screen.findByRole('button', { name: 'Disable connection' }));
    await userEvent.click(screen.getByText('Confirm'));
    await waitFor(() => expect(mockUpdateConnection).toHaveBeenCalledWith('c1', { enabled: false }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Enable connection' })).not.toBeNull());
  });

  it('syncs and shows the summary; Sync is disabled when catalog sync is off', async () => {
    mockSyncConnection.mockResolvedValue({ catalogAvailable: true, added: ['x'], unavailable: [], restored: [], skipped: [] });
    renderDetail();
    await userEvent.click(await screen.findByRole('button', { name: /Sync/ }));
    await waitFor(() => expect(mockSyncConnection).toHaveBeenCalledWith('c1'));
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeNull());
  });

  it('the sync result says how many catalog models are not verified and were not proposed (ROUT-870)', async () => {
    mockSyncConnection.mockResolvedValue({ catalogAvailable: true, added: [], unavailable: [], restored: [], skipped: [], notVerified: 7 });
    renderDetail();
    await userEvent.click(await screen.findByRole('button', { name: /Sync/ }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('7 catalog models are not verified and were not proposed.'));
  });

  it('Sync disabled when catalog sync is off', async () => {
    mockGetConnections.mockResolvedValue([makeConnection({ catalogSync: false })]);
    renderDetail();
    expect(((await screen.findByRole('button', { name: /Sync/ })) as HTMLButtonElement).disabled).toBe(true);
  });

  it('removes the connection after confirming and returns to the list', async () => {
    renderDetail();
    await userEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    await userEvent.click(screen.getByText('Confirm'));
    await waitFor(() => expect(mockDeleteConnection).toHaveBeenCalledWith('c1'));
    expect(mockNavigate).toHaveBeenCalledWith('/dashboard/connections');
  });

  it('unknown id: not found; a direct link works because the page loads by id', async () => {
    renderDetail('nope');
    await waitFor(() => expect(screen.queryByText('Connection not found.')).not.toBeNull());
  });

  it('read-only roles see models but no connection or model actions', async () => {
    asRole(['connections:read', 'model:read']);
    renderDetail();
    await screen.findByText('gpt-a');
    expect(screen.queryByRole('link', { name: 'Edit' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Remove|Sync/ })).toBeNull();
    expect(screen.queryByRole('link', { name: /Add model/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Test gpt-a' })).not.toBeNull();
    expect(within(document.body).queryByRole('link', { name: 'Edit gpt-a' })).toBeNull();
  });
});
