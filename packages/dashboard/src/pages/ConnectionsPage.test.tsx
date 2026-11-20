import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

vi.mock('../api', () => ({
  getConnections: vi.fn(),
  deleteConnection: vi.fn(),
  getModels: vi.fn(),
  getProviders: vi.fn(),
  deleteModel: vi.fn(),
  testModel: vi.fn(),
  getProviderHealth: vi.fn(),
  syncConnection: vi.fn(),
  setModelsEnabled: vi.fn(),
}));

const mockNavigate = vi.fn();
vi.mock('react-router-dom', async (importActual) => {
  const actual = await importActual<typeof import('react-router-dom')>();
  return { ...actual, useNavigate: () => mockNavigate };
});

vi.mock('../AuthContext', () => ({
  useAuth: vi.fn(),
}));

vi.mock('../components/ConfirmDialog', () => ({
  ConfirmDialog: ({ message, onConfirm, onCancel }: { message: string; onConfirm: () => void; onCancel: () => void }) => (
    <div data-testid="confirm-dialog">
      <span>{message}</span>
      <button onClick={onConfirm}>Confirm</button>
      <button onClick={onCancel}>Cancel</button>
    </div>
  ),
}));

vi.mock('./ConnectionFormPage', () => ({
  ConnectionFormPage: (p: { id?: string; onSaved: (id: string) => void; onCancel: () => void }) => (
    <div data-testid="conn-form">
      <span>conn-form:{p.id ?? 'new'}</span>
      <input aria-label="conn-field" />
      <button onClick={() => p.onSaved(p.id ?? 'new-id')}>save-conn</button>
      <button onClick={p.onCancel}>cancel-conn</button>
    </div>
  ),
}));
vi.mock('./ModelFormPage', () => ({
  ModelFormPage: (p: { modelId?: string; connectionId?: string; onSaved: () => void }) => (
    <div data-testid="model-form"><span>model-form:{p.modelId ?? 'new'}:{p.connectionId ?? '-'}</span><button onClick={p.onSaved}>save-model</button></div>
  ),
}));

import { ConnectionsPage } from './ConnectionsPage';
import { getConnections, deleteConnection, getModels, getProviders, getProviderHealth, syncConnection, setModelsEnabled } from '../api';
import { useAuth } from '../AuthContext';

const mockGetConnections = vi.mocked(getConnections as () => Promise<unknown>);
const mockDeleteConnection = vi.mocked(deleteConnection as (...a: unknown[]) => Promise<unknown>);
const mockGetModels = vi.mocked(getModels as () => Promise<unknown>);
const mockGetProviders = vi.mocked(getProviders as () => Promise<unknown>);
const mockGetHealth = vi.mocked(getProviderHealth as () => Promise<unknown>);
const mockSyncConnection = vi.mocked(syncConnection as (id: string) => Promise<unknown>);
const mockUseAuth = vi.mocked(useAuth);

function makeConnection(overrides: Record<string, unknown> = {}) {
  return {
    id: 'c1', providerId: 'openai', label: 'My OpenAI', credentials: undefined,
    endpoint: 'https://api.openai.com/v1', enabled: true, ...overrides,
  };
}

/** Opens the ⋯ menu of a row and picks an item. */
async function pickAction(owner: string, item: string | RegExp) {
  await userEvent.click(screen.getByRole('button', { name: `Actions for ${owner}` }));
  await userEvent.click(screen.getByRole('menuitem', { name: item }));
}

function renderPage() {
  return render(
    <MemoryRouter>
      <ConnectionsPage />
    </MemoryRouter>
  );
}

beforeEach(() => {
  mockGetConnections.mockResolvedValue([]);
  mockGetModels.mockResolvedValue([]);
  mockGetProviders.mockResolvedValue({ openai: { endpoint: 'x', models: [{ id: 'gpt-a' }] }, custom: { endpoint: '', models: [] } });
  mockGetHealth.mockResolvedValue({ providers: [] });
  mockDeleteConnection.mockResolvedValue(undefined);
  mockGetModels.mockResolvedValue([]);
  mockUseAuth.mockReturnValue({
    user: { id: 'u1', email: 'admin@test.com', role: 'admin' },
    isLoading: false,
    login: vi.fn(),
    loginDirect: vi.fn(),
    logout: vi.fn(),
    updateUser: vi.fn(),
    can: vi.fn().mockReturnValue(true),
  });
});

afterEach(() => vi.clearAllMocks());

describe('ConnectionsPage — access control', () => {
  it('shows access-denied state when lacking connections:read', async () => {
    mockUseAuth.mockReturnValue({
      user: { id: 'u1', email: 'user@test.com', role: 'member' },
      isLoading: false,
      login: vi.fn(), loginDirect: vi.fn(), logout: vi.fn(), updateUser: vi.fn(),
      can: vi.fn().mockReturnValue(false),
    });
    renderPage();
    await waitFor(() => expect(screen.queryByText(/don't have permission/i)).not.toBeNull());
    expect(mockGetConnections).not.toHaveBeenCalled();
  });
});

describe('ConnectionsPage — list', () => {
  it('shows empty state when no connections', async () => {
    renderPage();
    await waitFor(() => expect(screen.queryByText(/No connections yet/i)).not.toBeNull());
  });

  it('renders connection rows without exposing credentials', async () => {
    mockGetConnections.mockResolvedValue([makeConnection()]);
    renderPage();
    await waitFor(() => expect(screen.queryByText('My OpenAI')).not.toBeNull());
    expect(screen.getByText('openai')).not.toBeNull();
    expect(screen.queryByText(/credential/i)).toBeNull();
  });

  it('shows the upstream provider name of a custom connection (T205)', async () => {
    mockGetConnections.mockResolvedValue([makeConnection({ providerId: 'custom', providerName: 'deepseek', label: 'DeepSeek' })]);
    renderPage();
    await waitFor(() => expect(screen.queryByText('DeepSeek')).not.toBeNull());
    expect(screen.getByText('custom')).not.toBeNull();
    expect(screen.getByText('deepseek')).not.toBeNull();
  });

  it('shows an error state when loading fails', async () => {
    mockGetConnections.mockRejectedValue(new Error('boom'));
    renderPage();
    await waitFor(() => expect(screen.queryByText('boom')).not.toBeNull());
  });

  it('shows a fallback message when loading fails with a non-Error value', async () => {
    mockGetConnections.mockRejectedValue('oops');
    renderPage();
    await waitFor(() => expect(screen.queryByText('Failed to load connections')).not.toBeNull());
  });
});

describe('ConnectionsPage — navigation to dedicated pages', () => {
  it('opens the create drawer when clicking Add Connection', async () => {
    const user = userEvent.setup();
    renderPage();
    await waitFor(() => expect(screen.queryByText(/No connections yet/i)).not.toBeNull());

    await user.click(screen.getByRole('button', { name: /add connection/i }));

    expect(screen.getByRole('dialog', { name: 'Add Connection' })).not.toBeNull();
    expect(screen.getByText('conn-form:new')).not.toBeNull();
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('opens the edit drawer from the row menu', async () => {
    const user = userEvent.setup();
    mockGetConnections.mockResolvedValue([makeConnection()]);
    renderPage();
    await waitFor(() => expect(screen.queryByText('My OpenAI')).not.toBeNull());

    await pickAction('My OpenAI', 'Edit');

    expect(screen.getByText('conn-form:c1')).not.toBeNull();
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('opens the edit drawer when clicking the row', async () => {
    const user = userEvent.setup();
    mockGetConnections.mockResolvedValue([makeConnection()]);
    renderPage();
    await waitFor(() => expect(screen.queryByText('My OpenAI')).not.toBeNull());

    await user.click(screen.getByText('My OpenAI'));

    expect(screen.getByText('conn-form:c1')).not.toBeNull();
  });

  it('leaves the row inert without connections:manage', async () => {
    mockUseAuth.mockReturnValue({
      user: { id: 'u1', email: 'user@test.com', role: 'member' },
      isLoading: false,
      login: vi.fn(), loginDirect: vi.fn(), logout: vi.fn(), updateUser: vi.fn(),
      can: vi.fn().mockImplementation((p: string) => p === 'connections:read'),
    });
    const user = userEvent.setup();
    mockGetConnections.mockResolvedValue([makeConnection()]);
    renderPage();
    await waitFor(() => expect(screen.queryByText('My OpenAI')).not.toBeNull());

    await user.click(screen.getByText('My OpenAI'));

    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('does not render the add button without connections:manage', async () => {
    mockUseAuth.mockReturnValue({
      user: { id: 'u1', email: 'user@test.com', role: 'member' },
      isLoading: false,
      login: vi.fn(), loginDirect: vi.fn(), logout: vi.fn(), updateUser: vi.fn(),
      can: vi.fn().mockImplementation((p: string) => p === 'connections:read'),
    });
    renderPage();
    await waitFor(() => expect(screen.queryByText(/No connections yet/i)).not.toBeNull());
    expect(screen.queryByRole('button', { name: /add connection/i })).toBeNull();
  });

  it('hides edit/delete actions without connections:manage', async () => {
    mockUseAuth.mockReturnValue({
      user: { id: 'u1', email: 'user@test.com', role: 'member' },
      isLoading: false,
      login: vi.fn(), loginDirect: vi.fn(), logout: vi.fn(), updateUser: vi.fn(),
      can: vi.fn().mockImplementation((p: string) => p === 'connections:read'),
    });
    mockGetConnections.mockResolvedValue([makeConnection()]);
    renderPage();
    await waitFor(() => expect(screen.queryByText('My OpenAI')).not.toBeNull());

    await userEvent.click(screen.getByRole('button', { name: 'Actions for My OpenAI' }));
    expect(screen.queryByRole('menuitem', { name: 'Edit' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Remove' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: /Add model/ })).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'Models' })).not.toBeNull();
  });
});

describe('ConnectionsPage — remove connection', () => {
  it('removes a connection after confirming', async () => {
    const user = userEvent.setup();
    mockGetConnections.mockResolvedValue([makeConnection()]);
    renderPage();
    await waitFor(() => expect(screen.queryByText('My OpenAI')).not.toBeNull());

    await pickAction('My OpenAI', 'Remove');
    await user.click(screen.getByText('Confirm'));

    await waitFor(() => expect(mockDeleteConnection).toHaveBeenCalledWith('c1'));
  });

  it('cancels deletion without calling the API', async () => {
    const user = userEvent.setup();
    mockGetConnections.mockResolvedValue([makeConnection()]);
    renderPage();
    await waitFor(() => expect(screen.queryByText('My OpenAI')).not.toBeNull());

    await pickAction('My OpenAI', 'Remove');
    await user.click(screen.getByText('Cancel'));

    expect(mockDeleteConnection).not.toHaveBeenCalled();
    expect(screen.queryByTestId('confirm-dialog')).toBeNull();
  });

  it('shows an error when deletion fails', async () => {
    const user = userEvent.setup();
    mockGetConnections.mockResolvedValue([makeConnection()]);
    mockDeleteConnection.mockRejectedValue(new Error('delete failed'));
    renderPage();
    await waitFor(() => expect(screen.queryByText('My OpenAI')).not.toBeNull());

    await pickAction('My OpenAI', 'Remove');
    await user.click(screen.getByText('Confirm'));

    await waitFor(() => expect(screen.queryByText('delete failed')).not.toBeNull());
  });

  it('scrolls the deletion error into view and shows the 409 usedBy message', async () => {
    const user = userEvent.setup();
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    mockGetConnections.mockResolvedValue([makeConnection()]);
    mockDeleteConnection.mockRejectedValue(new Error('Connection is used by model(s): gpt-4o'));
    renderPage();
    await waitFor(() => expect(screen.queryByText('My OpenAI')).not.toBeNull());

    await pickAction('My OpenAI', 'Remove');
    await user.click(screen.getByText('Confirm'));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('used by model(s): gpt-4o');
    expect(scroll).toHaveBeenCalled();
  });

  it('shows a fallback message when deletion fails with a non-Error value', async () => {
    const user = userEvent.setup();
    mockGetConnections.mockResolvedValue([makeConnection()]);
    mockDeleteConnection.mockRejectedValue('oops');
    renderPage();
    await waitFor(() => expect(screen.queryByText('My OpenAI')).not.toBeNull());

    await pickAction('My OpenAI', 'Remove');
    await user.click(screen.getByText('Confirm'));

    await waitFor(() => expect(screen.queryByText('Failed to delete connection')).not.toBeNull());
  });

  it('shows a disabled connection status', async () => {
    mockGetConnections.mockResolvedValue([makeConnection(), makeConnection({ id: 'c2', label: 'Second', enabled: false })]);
    renderPage();
    await waitFor(() => expect(screen.queryByText('My OpenAI')).not.toBeNull());
    expect(screen.getByText('Disabled')).not.toBeNull();
  });
});

describe('ConnectionsPage — provider/model tree', () => {
  const model = (id: string, connectionId?: string) => ({
    id, name: id, provider: 'openai', endpoint: '', connectionId,
    cost: { inputPerMillion: 1, outputPerMillion: 2 }, contextWindow: 128000,
  });

  beforeEach(() => {
    mockGetConnections.mockResolvedValue([makeConnection(), makeConnection({ id: 'c2', label: 'Empty one' })]);
    mockGetModels.mockResolvedValue([model('gpt-a', 'c1'), model('lonely')]);
  });

  it('expands a connection to its models, with counts, and lists orphan models', async () => {
    renderPage();
    const toggle = await screen.findByRole('button', { name: /Show or hide models of My OpenAI/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    await waitFor(() => expect(screen.getByText('1 model')).not.toBeNull());
    expect(screen.queryByText('gpt-a')).toBeNull();
    await userEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('gpt-a')).not.toBeNull();
    expect(screen.getByText('lonely')).not.toBeNull(); // orphan node is always visible
    expect(screen.getByText(/Models without a connection \(1\)/)).not.toBeNull();
  });

  it('toggles a model off and on from the tree (ROUT-769)', async () => {
    const mockSet = vi.mocked(setModelsEnabled as (...a: unknown[]) => Promise<unknown>);
    mockSet.mockResolvedValueOnce({ models: [{ ...model('gpt-a', 'c1'), enabled: false }] });
    mockSet.mockResolvedValueOnce({ models: [{ ...model('gpt-a', 'c1'), enabled: true }] });
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: /Show or hide models of My OpenAI/ }));
    await pickAction('gpt-a', 'Disable');
    expect(mockSet).toHaveBeenLastCalledWith(['gpt-a'], false);
    await pickAction('gpt-a', 'Enable');
    expect(mockSet).toHaveBeenLastCalledWith(['gpt-a'], true);
  });

  it('lists a model whose connectionId is missing from /connections as orphan (reduced permissions)', async () => {
    mockGetModels.mockResolvedValue([model('gpt-a', 'c1'), model('ghost', 'conn-not-listed')]);
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: /Show or hide models of My OpenAI/ }));
    expect(screen.getByText('ghost')).not.toBeNull();
    expect(screen.getByText(/Models without a connection \(1\)/)).not.toBeNull();
  });

  it('empty connection shows the empty state and an add-model link', async () => {
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: /Show or hide models of Empty one/ }));
    expect(screen.getByText('No models on this connection yet.')).not.toBeNull();
    await userEvent.click(screen.getAllByRole('button', { name: /Add model/ })[0]!);
    expect(screen.getByText('model-form:new:c2')).not.toBeNull();
  });

  it('without model:read there is no tree and models are not fetched', async () => {
    mockUseAuth.mockReturnValue({
      user: { id: 'u1', email: 'v@test.com', role: 'viewer' },
      isLoading: false, login: vi.fn(), loginDirect: vi.fn(), logout: vi.fn(), updateUser: vi.fn(),
      can: vi.fn((p: string) => p === 'connections:read'),
    });
    renderPage();
    await screen.findByText('My OpenAI');
    expect(screen.queryByRole('button', { name: /Show or hide models of My OpenAI/ })).toBeNull();
    expect(mockGetModels).not.toHaveBeenCalled();
  });

  it('without model:write the model actions are read-only', async () => {
    mockUseAuth.mockReturnValue({
      user: { id: 'u1', email: 'v@test.com', role: 'viewer' },
      isLoading: false, login: vi.fn(), loginDirect: vi.fn(), logout: vi.fn(), updateUser: vi.fn(),
      can: vi.fn((p: string) => p === 'connections:read' || p === 'model:read'),
    });
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: /Show or hide models of My OpenAI/ }));
    expect(screen.getByText('gpt-a')).not.toBeNull();
    expect(screen.queryByRole('button', { name: /Add model/ })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Actions for gpt-a' }));
    expect(screen.queryByRole('menuitem', { name: 'Remove' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Edit' })).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'Test' })).not.toBeNull();
  });
});

describe('ConnectionsPage — catalog models and sync (ROUT-437)', () => {
  const asRole = (perms: string[]) => mockUseAuth.mockReturnValue({
    user: { id: 'u1', email: 'u@test.com', role: 'member' },
    isLoading: false, login: vi.fn(), loginDirect: vi.fn(), logout: vi.fn(), updateUser: vi.fn(),
    can: vi.fn((p: string) => perms.includes(p)),
  });
  const models = [
    { id: 'a', connectionId: 'c1', isNew: true, cost: {} },
    { id: 'b', connectionId: 'c1', isNew: true, cost: {} },
    { id: 'c', connectionId: 'c1', unavailable: 'removed', cost: {} },
    { id: 'd', connectionId: 'c2', cost: {} },
  ];

  it('shows total, new and unavailable counts next to the connection and links to the filtered models page', async () => {
    mockGetConnections.mockResolvedValue([makeConnection({ catalogSync: true })]);
    mockGetModels.mockResolvedValue(models);
    renderPage();
    const count = await screen.findByText(/^3 models/);
    expect(count.textContent).toContain('2 new');
    expect(count.textContent).toContain('1 unavailable');
    await pickAction('My OpenAI', 'Models');
    expect(mockNavigate).toHaveBeenCalledWith('/dashboard/models?connection=c1');
  });

  it('shows the state of each model in the tree (enabled, new, unavailable with its reason)', async () => {
    mockGetConnections.mockResolvedValue([makeConnection()]);
    mockGetModels.mockResolvedValue([
      { id: 'on', connectionId: 'c1', cost: {} },
      { id: 'fresh', connectionId: 'c1', isNew: true, enabled: false, cost: {} },
      { id: 'gone', connectionId: 'c1', unavailable: 'deprecated', cost: {} },
    ]);
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: /Show or hide models of My OpenAI/ }));
    expect(screen.getAllByText('Enabled')).toHaveLength(2); // connection and model
    expect(screen.getByText('New')).not.toBeNull();
    expect(screen.getByText(/^Unavailable \(/)).not.toBeNull();
  });

  it('operator syncs and sees the summary', async () => {
    mockGetConnections.mockResolvedValue([makeConnection({ catalogSync: true })]);
    mockSyncConnection.mockResolvedValue({ added: ['x', 'y'], unavailable: [], restored: [], skipped: [], catalogAvailable: true });
    renderPage();
    await screen.findByText('My OpenAI');
    await pickAction('My OpenAI', /Sync models/);
    expect(mockSyncConnection).toHaveBeenCalledWith('c1');
    expect(await screen.findByText(/2 added/)).not.toBeNull();
  });

  it('disables Sync with a tooltip when catalog sync is off', async () => {
    mockGetConnections.mockResolvedValue([makeConnection()]);
    renderPage();
    await screen.findByText('My OpenAI');
    await userEvent.click(screen.getByRole('button', { name: 'Actions for My OpenAI' }));
    const item = screen.getByRole('menuitem', { name: /Sync models/ });
    expect((item as HTMLButtonElement).disabled).toBe(true);
    expect(item.getAttribute('title')).toMatch(/Catalog sync is off/);
  });

  it('viewer sees counts but no Sync button', async () => {
    asRole(['connections:read', 'model:read']);
    mockGetConnections.mockResolvedValue([makeConnection({ catalogSync: true })]);
    mockGetModels.mockResolvedValue(models);
    renderPage();
    await screen.findByText('My OpenAI');
    await userEvent.click(screen.getByRole('button', { name: 'Actions for My OpenAI' }));
    expect(screen.queryByRole('menuitem', { name: /Sync models/ })).toBeNull();
    expect(screen.getByText(/^3 models/)).not.toBeNull();
  });
});

describe('ConnectionsPage — tree search, remembered expansion, health (ROUT-766)', () => {
  const conns = [
    makeConnection({ id: 'c1', label: 'Alpha' }),
    makeConnection({ id: 'c2', label: 'Beta', providerId: 'anthropic', endpoint: 'https://api.anthropic.com' }),
  ];
  const models = [
    { id: 'gpt-4o', connectionId: 'c1', cost: {} },
    { id: 'gpt-mini', connectionId: 'c1', cost: {} },
    { id: 'claude-x', connectionId: 'c2', cost: {} },
  ];
  beforeEach(() => {
    localStorage.clear();
    mockGetConnections.mockResolvedValue(conns);
    mockGetModels.mockResolvedValue(models);
  });

  it('filters connections by label and by model id, opening only matching models', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('Alpha');
    const box = screen.getByRole('searchbox');
    await user.type(box, 'claude');
    expect(screen.queryByText('Alpha')).toBeNull();
    expect(screen.getByText('Beta')).not.toBeNull();
    expect(screen.getByText('claude-x')).not.toBeNull();
    await user.clear(box);
    await user.type(box, 'gpt-mini');
    expect(screen.getByText('gpt-mini')).not.toBeNull();
    expect(screen.queryByText('gpt-4o')).toBeNull();
    await user.clear(box);
    await user.type(box, 'alpha');
    // connection matches by itself: stays closed unless opened, no model filtering needed
    expect(screen.queryByText('Beta')).toBeNull();
  });

  it('shows an empty state when nothing matches', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('Alpha');
    await user.type(screen.getByRole('searchbox'), 'zzz');
    expect(screen.getByText(/No connection or model matches/)).not.toBeNull();
  });

  it('remembers expanded connections after a reload', async () => {
    const user = userEvent.setup();
    const first = renderPage();
    await screen.findByText('Alpha');
    await user.click(screen.getByRole('button', { name: /Show or hide models of Alpha/ }));
    expect(screen.getByText('gpt-4o')).not.toBeNull();
    first.unmount();
    renderPage();
    expect(await screen.findByText('gpt-4o')).not.toBeNull();
    expect(screen.queryByText('claude-x')).toBeNull();
  });

  it('shows the worst model health on the connection without opening it', async () => {
    mockGetHealth.mockResolvedValue({ providers: [
      { modelId: 'gpt-4o', status: 'healthy' }, { modelId: 'gpt-mini', status: 'degraded' },
    ] });
    renderPage();
    const count = await screen.findByText(/^2 models/);
    await waitFor(() => expect(count.textContent).toMatch(/degraded/i));
    expect(screen.queryByText('gpt-4o')).toBeNull();
  });

  it('tells the user when models or health fail to load', async () => {
    mockGetModels.mockRejectedValue(new Error('x'));
    renderPage();
    expect(await screen.findByText(/could not be loaded/)).not.toBeNull();
    expect(screen.getByText('Alpha')).not.toBeNull();
  });
});

describe('ConnectionsPage — import from the catalog (ROUT-768)', () => {
  beforeEach(() => localStorage.clear());
  const open = () => screen.findByRole('button', { name: /Show or hide models of/ }).then(b => userEvent.click(b));

  it('offers "Import from the catalog" only on a connection whose provider has a catalog', async () => {
    mockGetConnections.mockResolvedValue([makeConnection(), makeConnection({ id: 'c9', providerId: 'custom', label: 'Mine' })]);
    renderPage();
    const toggles = await screen.findAllByRole('button', { name: /Show or hide models of/ });
    await userEvent.click(toggles[0]!);
    await userEvent.click(toggles[1]!);
    const links = await screen.findAllByRole('link', { name: 'Import from the catalog' });
    expect(links).toHaveLength(1);
    expect(links[0]!.getAttribute('href')).toBe('/dashboard/models/discover?connection=c1');
  });

  it('does not offer it without connections:manage', async () => {
    mockGetConnections.mockResolvedValue([makeConnection()]);
    mockUseAuth.mockReturnValue({
      user: { id: 'u1', email: 'u@test.com', role: 'member' }, isLoading: false, login: vi.fn(), loginDirect: vi.fn(), logout: vi.fn(), updateUser: vi.fn(),
      can: vi.fn((p: string) => ['connections:read', 'model:read', 'model:write'].includes(p)),
    });
    renderPage();
    await open();
    await screen.findByText('Add model');
    expect(screen.queryByRole('link', { name: 'Import from the catalog' })).toBeNull();
  });

  it('?connection=ID opens that connection (the way back from the import)', async () => {
    mockGetConnections.mockResolvedValue([makeConnection()]);
    mockGetModels.mockResolvedValue([{ id: 'My OpenAI/gpt-a', connectionId: 'c1', cost: {} }]);
    render(<MemoryRouter initialEntries={['/dashboard/connections?connection=c1']}><ConnectionsPage /></MemoryRouter>);
    expect(await screen.findByText('My OpenAI/gpt-a')).not.toBeNull();
  });
});

describe('ConnectionsPage — drawer and row menu (ROUT-767)', () => {
  const model = { id: 'gpt-a', connectionId: 'c1', cost: {} };
  beforeEach(() => {
    localStorage.clear();
    mockGetConnections.mockResolvedValue([makeConnection()]);
    mockGetModels.mockResolvedValue([model]);
  });

  it('menu: arrows move, Esc closes and returns focus to the trigger', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('My OpenAI');
    const trigger = screen.getByRole('button', { name: 'Actions for My OpenAI' });
    await user.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(screen.getAllByRole('menuitem')[0]);
    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(screen.getAllByRole('menuitem')[1]);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('returns focus to the menu trigger when the drawer closes (Esc), and keeps Tab inside it', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('My OpenAI');
    const trigger = screen.getByRole('button', { name: 'Actions for My OpenAI' });
    await pickAction('My OpenAI', 'Edit');
    const dialog = screen.getByRole('dialog');
    expect(document.activeElement).toBe(dialog);
    for (let i = 0; i < 6; i++) {
      await user.tab();
      expect(dialog.contains(document.activeElement)).toBe(true);
    }
    await user.tab({ shift: true });
    await user.tab({ shift: true });
    expect(dialog.contains(document.activeElement)).toBe(true);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('adds a model from the connection menu with the connection preselected, then refreshes the tree', async () => {
    renderPage();
    await screen.findByText('My OpenAI');
    await pickAction('My OpenAI', /Add model/);
    expect(screen.getByRole('dialog', { name: 'Add Model' })).not.toBeNull();
    expect(screen.getByText('model-form:new:c1')).not.toBeNull();
    mockGetModels.mockClear();
    await userEvent.click(screen.getByText('save-model'));
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(mockGetModels).toHaveBeenCalled());
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('edits a model from its menu in the drawer', async () => {
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: /Show or hide models of My OpenAI/ }));
    await pickAction('gpt-a', 'Edit');
    expect(screen.getByRole('dialog', { name: 'Edit Model' })).not.toBeNull();
    expect(screen.getByText('model-form:gpt-a:-')).not.toBeNull();
  });

  it('keeps the tree state (expansion) while the drawer is open and after saving', async () => {
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: /Show or hide models of My OpenAI/ }));
    await pickAction('My OpenAI', 'Edit');
    await userEvent.click(screen.getByText('save-conn'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText('gpt-a')).not.toBeNull();
  });

  it('Esc closes a clean drawer; a dirty one asks before discarding', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('My OpenAI');
    await pickAction('My OpenAI', 'Edit');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();

    await pickAction('My OpenAI', 'Edit');
    await user.type(screen.getByLabelText('conn-field'), 'x');
    await user.click(screen.getByRole('button', { name: 'Close panel' }));
    expect(screen.getByTestId('confirm-dialog').textContent).toMatch(/unsaved changes/i);
    await user.click(screen.getByText('Cancel'));
    expect(screen.getByRole('dialog')).not.toBeNull();
    await user.click(screen.getByRole('button', { name: 'cancel-conn' }));
    await user.click(screen.getByText('Confirm'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
