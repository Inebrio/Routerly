import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router-dom';

vi.mock('../api', () => ({
  getConnections: vi.fn(),
  getConnectionQuota: vi.fn().mockResolvedValue({ windows: [] }),
  createConnection: vi.fn(),
  updateConnection: vi.fn(),
  getProviderDescriptors: vi.fn(),
  testOpenAIOAuth: vi.fn(),
  startGithubCopilotDeviceFlow: vi.fn(),
  pollGithubCopilotDeviceFlow: vi.fn(),
  startOpenAILogin: vi.fn(),
  getOpenAILogin: vi.fn(),
  cancelOpenAILogin: vi.fn().mockResolvedValue(undefined),
}));

const denied: string[] = [];
vi.mock('../AuthContext', () => ({
  useAuth: () => ({ can: (p: string) => !denied.includes(p) }),
}));

const mockNavigate = vi.fn();
vi.mock('react-router-dom', async (importActual) => {
  const actual = await importActual<typeof import('react-router-dom')>();
  return { ...actual, useNavigate: () => mockNavigate };
});

import { ConnectionFormPage } from './ConnectionFormPage';
import {
  getConnections, createConnection, updateConnection, getProviderDescriptors, getConnectionQuota,
  startGithubCopilotDeviceFlow, pollGithubCopilotDeviceFlow, startOpenAILogin, getOpenAILogin,
} from '../api';

const mockGetConnections = vi.mocked(getConnections as () => Promise<unknown>);
const mockCreateConnection = vi.mocked(createConnection as (...a: unknown[]) => Promise<unknown>);
const mockUpdateConnection = vi.mocked(updateConnection as (...a: unknown[]) => Promise<unknown>);
const mockGetDescriptors = vi.mocked(getProviderDescriptors as () => Promise<unknown>);

function makeConnection(overrides: Record<string, unknown> = {}) {
  return {
    id: 'c1', providerId: 'openai', label: 'My OpenAI', credentials: undefined,
    endpoint: 'https://api.openai.com/v1', enabled: true, ...overrides,
  };
}

function makeDescriptor(overrides: Record<string, unknown> = {}) {
  return { id: 'openai', label: 'OpenAI', protocol: 'openai', supportLevel: 'native', nativeCapabilities: {}, ...overrides };
}

function renderNew() {
  return render(
    <MemoryRouter initialEntries={['/dashboard/connections/new']}>
      <Routes>
        <Route path="/dashboard/connections/new" element={<ConnectionFormPage />} />
      </Routes>
    </MemoryRouter>
  );
}

function renderEdit(id = 'c1') {
  return render(
    <MemoryRouter initialEntries={[`/dashboard/connections/${id}/edit`]}>
      <Routes>
        <Route path="/dashboard/connections/:id/edit" element={<ConnectionFormPage />} />
      </Routes>
    </MemoryRouter>
  );
}

beforeEach(() => {
  mockGetDescriptors.mockResolvedValue([makeDescriptor()]);
  mockGetConnections.mockResolvedValue([makeConnection()]);
  mockCreateConnection.mockResolvedValue(makeConnection({ id: 'c-new' }));
  mockUpdateConnection.mockResolvedValue(makeConnection({ label: 'Updated' }));
});

afterEach(() => vi.clearAllMocks());

describe('ConnectionFormPage — create mode', () => {
  it('renders an empty form', async () => {
    renderNew();
    await waitFor(() => expect(screen.queryByText('Add connection')).not.toBeNull());
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('');
  });

  it('previews the name the server would generate, avoiding the ones already taken', async () => {
    mockGetConnections.mockResolvedValue([makeConnection({ label: 'openai' })]);
    renderNew();
    await waitFor(() => expect(screen.queryByText('Add connection')).not.toBeNull());

    expect((screen.getByLabelText('Name') as HTMLInputElement).placeholder).toBe('openai-2');
  });

  it('creates a connection with a blank name, letting the server name it', async () => {
    const user = userEvent.setup();
    renderNew();
    await waitFor(() => expect(screen.queryByText('Add connection')).not.toBeNull());

    await user.click(screen.getByRole('button', { name: /^create$/i }));

    await waitFor(() => expect(mockCreateConnection).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'openai', label: '',
    })));
  });

  it('groups the provider tiles by how the account is obtained', async () => {
    mockGetDescriptors.mockResolvedValue([
      makeDescriptor(),
      makeDescriptor({ id: 'bedrock', label: 'AWS Bedrock' }),
      makeDescriptor({ id: 'anthropic-oauth', label: 'Anthropic (OAuth)', supportLevel: 'oauth' }),
      makeDescriptor({ id: 'openai-web', label: 'OpenAI (Web)', supportLevel: 'web' }),
      makeDescriptor({ id: 'ollama', label: 'Ollama' }),
    ]);
    renderNew();
    await waitFor(() => expect(screen.queryByText('Add connection')).not.toBeNull());

    for (const group of ['Direct API', 'Cloud platform', 'Subscription', 'Browser session', 'Self-hosted']) {
      expect(screen.queryByText(group)).not.toBeNull();
    }
    const names = (group: string) => within(screen.getByRole('group', { name: group })).getAllByRole('button').map(b => b.textContent?.replace(/^[A-Z]{2}/, ''));
    expect(names('Cloud platform')).toEqual(['AWS Bedrock']);
    expect(names('Self-hosted')).toEqual(['Ollama']);
    // The picked provider is the pressed tile, no dropdown to open.
    expect(screen.getByRole('button', { name: 'OpenAI' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: 'Ollama' }).getAttribute('aria-pressed')).toBe('false');
  });

  it('shows OmniRoute as a provider of its own, with its mark, in the self-hosted group (ROUT-547)', async () => {
    mockGetDescriptors.mockResolvedValue([makeDescriptor(), makeDescriptor({ id: 'omniroute', label: 'OmniRoute', supportLevel: 'compatible' })]);
    renderNew();
    const tile = await screen.findByRole('button', { name: 'OmniRoute' });
    expect(within(screen.getByRole('group', { name: 'Self-hosted' })).getByRole('button', { name: 'OmniRoute' })).toBe(tile);
    // Own glyph (hub with spokes), not a monogram; decorative: the name is the tile text.
    expect(tile.querySelector('svg')!.getAttribute('aria-hidden')).toBe('true');
    expect(tile.querySelector('svg text')).toBeNull();
    expect(tile.querySelector('svg circle')).not.toBeNull();
  });

  it('offers Ollama Cloud under Direct API, endpoint prefilled, key required with a link to create it (ROUT-649)', async () => {
    const user = userEvent.setup();
    mockGetDescriptors.mockResolvedValue([makeDescriptor(), makeDescriptor({ id: 'ollama-cloud', label: 'Ollama Cloud', supportLevel: 'native' })]);
    renderNew();
    await waitFor(() => expect(screen.queryByText('Add connection')).not.toBeNull());
    expect(within(screen.getByRole('group', { name: 'Direct API' })).getByRole('button', { name: 'Ollama Cloud' })).not.toBeNull();

    await user.click(screen.getByRole('button', { name: 'Ollama Cloud' }));

    expect(screen.getByDisplayValue('https://ollama.com/v1')).not.toBeNull();
    expect(screen.getByPlaceholderText('Ollama Cloud API key').hasAttribute('required')).toBe(true);
    expect(screen.getByRole('link', { name: 'ollama.com/settings/keys' }).getAttribute('href')).toBe('https://ollama.com/settings/keys');
  });

  it('offers MiniMax under Direct API, endpoint prefilled, key required with a link to create it (ROUT-975)', async () => {
    const user = userEvent.setup();
    mockGetDescriptors.mockResolvedValue([makeDescriptor(), makeDescriptor({ id: 'minimax', label: 'MiniMax', supportLevel: 'native' })]);
    renderNew();
    await waitFor(() => expect(screen.queryByText('Add connection')).not.toBeNull());
    expect(within(screen.getByRole('group', { name: 'Direct API' })).getByRole('button', { name: 'MiniMax' })).not.toBeNull();

    await user.click(screen.getByRole('button', { name: 'MiniMax' }));

    expect(screen.getByDisplayValue('https://api.minimax.io/v1')).not.toBeNull();
    expect(screen.getByPlaceholderText('MiniMax API key').hasAttribute('required')).toBe(true);
    expect(screen.getByRole('link', { name: 'platform.minimax.io' }).getAttribute('href')).toBe('https://platform.minimax.io');
  });

  it('does not submit a web-session connection without its token', async () => {
    const user = userEvent.setup();
    mockGetDescriptors.mockResolvedValue([
      makeDescriptor(),
      makeDescriptor({ id: 'openai-web', label: 'OpenAI (Web)', supportLevel: 'web' }),
    ]);
    renderNew();
    await waitFor(() => expect(screen.queryByText('Add connection')).not.toBeNull());

    await user.click(screen.getByRole('button', { name: 'OpenAI (Web)' }));
    await user.click(screen.getByRole('button', { name: /^create$/i }));

    expect(mockCreateConnection).not.toHaveBeenCalled();
  });

  it('carries the Enabled toggle in the page header', async () => {
    const user = userEvent.setup();
    renderNew();
    await waitFor(() => expect(screen.queryByText('Add connection')).not.toBeNull());

    const toggle = screen.getByLabelText('Enabled') as HTMLInputElement;
    expect(toggle.closest('.page-header')).not.toBeNull();
    expect(toggle.checked).toBe(true);

    await user.click(toggle);
    await user.click(screen.getByRole('button', { name: /^create$/i }));

    await waitFor(() => expect(mockCreateConnection).toHaveBeenCalledWith(expect.objectContaining({ enabled: false })));
  });

  it('creates a connection, sending endpoint top-level and credentials from the fields', async () => {
    const user = userEvent.setup();
    renderNew();
    await waitFor(() => expect(screen.queryByText('Add connection')).not.toBeNull());

    await user.type(screen.getByLabelText('Name'), 'My OpenAI');
    // The endpoint is left untouched: it arrives prefilled with the provider default (T204).
    // API key credential input.
    await user.type(screen.getByPlaceholderText('sk-…'), 'sk-secret');
    await user.click(screen.getByRole('button', { name: /^create$/i }));

    await waitFor(() => expect(mockCreateConnection).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'openai', label: 'My OpenAI', enabled: true,
      endpoint: 'https://api.openai.com/v1',
      credentials: { apiKey: 'sk-secret' },
    })));
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/dashboard/models?connection=c-new', { replace: true }));
  });

  it('shows an error when creation fails', async () => {
    const user = userEvent.setup();
    mockCreateConnection.mockRejectedValue(new Error('create failed'));
    renderNew();
    await waitFor(() => expect(screen.queryByText('Add connection')).not.toBeNull());

    await user.type(screen.getByLabelText('Name'), 'X');
    await user.click(screen.getByRole('button', { name: /^create$/i }));

    await waitFor(() => expect(screen.queryByText('create failed')).not.toBeNull());
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('shows a fallback message when creation fails with a non-Error value', async () => {
    const user = userEvent.setup();
    mockCreateConnection.mockRejectedValue('oops');
    renderNew();
    await waitFor(() => expect(screen.queryByText('Add connection')).not.toBeNull());

    await user.type(screen.getByLabelText('Name'), 'X');
    await user.click(screen.getByRole('button', { name: /^create$/i }));

    await waitFor(() => expect(screen.queryByText('Failed to create connection')).not.toBeNull());
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('navigates back to the list on cancel', async () => {
    const user = userEvent.setup();
    renderNew();
    await waitFor(() => expect(screen.queryByText('Add connection')).not.toBeNull());

    await user.click(screen.getByRole('button', { name: /^cancel$/i }));

    expect(mockNavigate).toHaveBeenCalledWith('/dashboard/connections');
    expect(mockCreateConnection).not.toHaveBeenCalled();
  });
});

describe('ConnectionFormPage — provider defaults (T204)', () => {
  it('prefills the endpoint of the provider the form opens on', async () => {
    renderNew();
    await waitFor(() => expect(screen.queryByText('Add connection')).not.toBeNull());

    expect(screen.getByDisplayValue('https://api.openai.com/v1')).not.toBeNull();
  });

  it('swaps the endpoint when another provider is picked', async () => {
    const user = userEvent.setup();
    mockGetDescriptors.mockResolvedValue([makeDescriptor(), makeDescriptor({ id: 'ollama', label: 'Ollama' })]);
    renderNew();
    await waitFor(() => expect(screen.queryByText('Add connection')).not.toBeNull());

    await user.click(screen.getByRole('button', { name: 'Ollama' }));

    expect(screen.getByDisplayValue('http://localhost:11434/v1')).not.toBeNull();
    expect(screen.queryByDisplayValue('https://api.openai.com/v1')).toBeNull();
  });

  it('offers OmniRoute under Self-hosted with its local endpoint prefilled, catalog off (ROUT-616)', async () => {
    const user = userEvent.setup();
    mockGetDescriptors.mockResolvedValue([makeDescriptor(), makeDescriptor({ id: 'omniroute', label: 'OmniRoute', supportLevel: 'compatible' })]);
    renderNew();
    await waitFor(() => expect(screen.queryByText('Add connection')).not.toBeNull());
    expect(screen.getByRole('group', { name: 'Self-hosted' }).textContent).toBe('OmniRoute');

    await user.click(screen.getByRole('button', { name: 'OmniRoute' }));

    expect(screen.getByDisplayValue('http://localhost:20128/v1')).not.toBeNull();
    expect((screen.getByLabelText(/Load models from the catalog/) as HTMLInputElement).checked).toBe(false);
  });

  it('prefills the TypeSafe AI endpoint from the shared provider list (ROUT-299)', async () => {
    const user = userEvent.setup();
    mockGetDescriptors.mockResolvedValue([makeDescriptor(), makeDescriptor({ id: 'typesafe', label: 'TypeSafe AI', supportLevel: 'compatible' })]);
    renderNew();
    await waitFor(() => expect(screen.queryByText('Add connection')).not.toBeNull());
    await user.click(screen.getByRole('button', { name: 'TypeSafe AI' }));
    expect(screen.getByDisplayValue('https://api.typesafe.ai/v1')).not.toBeNull();
  });

  it('leaves the endpoint empty for a provider that has no fixed address', async () => {
    const user = userEvent.setup();
    mockGetDescriptors.mockResolvedValue([makeDescriptor(), makeDescriptor({ id: 'bedrock', label: 'AWS Bedrock' })]);
    renderNew();
    await waitFor(() => expect(screen.queryByText('Add connection')).not.toBeNull());

    await user.click(screen.getByRole('button', { name: 'AWS Bedrock' }));

    const labelInput = screen.getByLabelText('Name');
    const endpointInput = screen.getAllByRole('textbox').find(t => t !== labelInput) as HTMLInputElement;
    expect(endpointInput.value).toBe('');
  });

  it('keeps the stored endpoint when editing, rather than the provider default', async () => {
    mockGetConnections.mockResolvedValue([makeConnection({ endpoint: 'https://proxy.internal/v1' })]);
    renderEdit();
    await waitFor(() => expect(screen.queryByText('Edit connection')).not.toBeNull());

    expect(screen.getByDisplayValue('https://proxy.internal/v1')).not.toBeNull();
  });
});

describe('ConnectionFormPage — edit mode', () => {
  it('loads and prefills the connection, with credentials left empty', async () => {
    renderEdit();
    await waitFor(() => expect(screen.queryByText('Edit connection')).not.toBeNull());

    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('My OpenAI');
    expect(screen.getByDisplayValue('https://api.openai.com/v1')).not.toBeNull();
    expect(screen.queryByText(/leave credential fields blank/i)).not.toBeNull();
    expect((screen.getByPlaceholderText('Leave blank to keep existing key') as HTMLInputElement).value).toBe('');
  });

  it('updates the connection and opens the models of the connection', async () => {
    const user = userEvent.setup();
    renderEdit();
    await waitFor(() => expect(screen.queryByText('Edit connection')).not.toBeNull());

    const labelInput = screen.getByLabelText('Name');
    await user.clear(labelInput);
    await user.type(labelInput, 'Renamed');
    await user.click(screen.getByRole('button', { name: /^save$/i }));

    await waitFor(() => expect(mockUpdateConnection).toHaveBeenCalledWith('c1', expect.objectContaining({
      label: 'Renamed', endpoint: 'https://api.openai.com/v1',
    })));
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/dashboard/models?connection=c1', { replace: true }));
  });

  it('prefills non-secret cloud fields when editing a bedrock connection, secret left blank', async () => {
    mockGetDescriptors.mockResolvedValue([makeDescriptor({ id: 'bedrock', label: 'AWS Bedrock', supportLevel: 'cloud' })]);
    mockGetConnections.mockResolvedValue([makeConnection({
      id: 'c1', providerId: 'bedrock', label: 'Bedrock',
      credentials: { awsRegion: 'us-east-1', awsAccessKeyId: 'AKIA-x' }, endpoint: undefined,
    })]);
    renderEdit();
    await waitFor(() => expect(screen.queryByText('Edit connection')).not.toBeNull());

    // Required non-secret fields prefilled so HTML5 validation passes on save.
    expect(screen.getByDisplayValue('us-east-1')).not.toBeNull();
    expect(screen.getByDisplayValue('AKIA-x')).not.toBeNull();
    // Secret never returned by the server, stays blank.
    expect((screen.getByPlaceholderText('Leave blank to keep existing') as HTMLInputElement).value).toBe('');
  });

  it('shows a not-found error when the connection does not exist', async () => {
    mockGetConnections.mockResolvedValue([]);
    renderEdit('missing');
    await waitFor(() => expect(screen.queryByText('Connection not found')).not.toBeNull());
  });

  it('shows an error when update fails', async () => {
    const user = userEvent.setup();
    mockUpdateConnection.mockRejectedValue(new Error('update failed'));
    renderEdit();
    await waitFor(() => expect(screen.queryByText('Edit connection')).not.toBeNull());

    await user.click(screen.getByRole('button', { name: /^save$/i }));

    await waitFor(() => expect(screen.queryByText('update failed')).not.toBeNull());
  });

  it('does not overwrite stored credentials when the credential fields are left blank on save', async () => {
    const user = userEvent.setup();
    renderEdit();
    await waitFor(() => expect(screen.queryByText('Edit connection')).not.toBeNull());

    await user.click(screen.getByRole('button', { name: /^save$/i }));

    await waitFor(() => expect(mockUpdateConnection).toHaveBeenCalledWith('c1', expect.not.objectContaining({ credentials: expect.anything() })));
  });

  it('sends credentials on save when a credential field is filled', async () => {
    const user = userEvent.setup();
    renderEdit();
    await waitFor(() => expect(screen.queryByText('Edit connection')).not.toBeNull());

    await user.type(screen.getByPlaceholderText('Leave blank to keep existing key'), 'sk-new');
    await user.click(screen.getByRole('button', { name: /^save$/i }));

    await waitFor(() => expect(mockUpdateConnection).toHaveBeenCalledWith('c1', expect.objectContaining({
      credentials: { apiKey: 'sk-new' },
    })));
  });

  it('shows a fallback message when update fails with a non-Error value', async () => {
    const user = userEvent.setup();
    mockUpdateConnection.mockRejectedValue('oops');
    renderEdit();
    await waitFor(() => expect(screen.queryByText('Edit connection')).not.toBeNull());

    await user.click(screen.getByRole('button', { name: /^save$/i }));

    await waitFor(() => expect(screen.queryByText('Failed to update connection')).not.toBeNull());
  });
});

describe('ConnectionFormPage — custom provider (T205)', () => {
  const UPSTREAM = 'e.g. deepseek, mistral, groq';

  beforeEach(() => {
    mockGetDescriptors.mockResolvedValue([
      makeDescriptor(),
      makeDescriptor({ id: 'custom', label: 'Custom (OpenAI-compatible)', supportLevel: 'compatible' }),
    ]);
  });

  it('asks for the upstream provider name only when the provider is custom', async () => {
    const user = userEvent.setup();
    renderNew();
    await waitFor(() => expect(screen.queryByText('Add connection')).not.toBeNull());

    expect(screen.queryByPlaceholderText(UPSTREAM)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Custom (OpenAI-compatible)' }));
    expect(screen.queryByPlaceholderText(UPSTREAM)).not.toBeNull();
  });

  it('creates a custom connection carrying its upstream provider name', async () => {
    const user = userEvent.setup();
    renderNew();
    await waitFor(() => expect(screen.queryByText('Add connection')).not.toBeNull());

    await user.click(screen.getByRole('button', { name: 'Custom (OpenAI-compatible)' }));
    await user.type(screen.getByPlaceholderText(UPSTREAM), 'deepseek');
    await user.type(screen.getByLabelText('Name'), 'DeepSeek');
    await user.click(screen.getByRole('button', { name: /^create$/i }));

    await waitFor(() => expect(mockCreateConnection).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'custom', providerName: 'deepseek', label: 'DeepSeek',
    })));
  });

  it('prefills the stored upstream name when editing a custom connection', async () => {
    mockGetConnections.mockResolvedValue([makeConnection({
      providerId: 'custom', providerName: 'deepseek', endpoint: 'https://api.deepseek.com/v1',
    })]);
    renderEdit();
    await waitFor(() => expect(screen.queryByText('Edit connection')).not.toBeNull());

    expect((screen.getByPlaceholderText(UPSTREAM) as HTMLInputElement).value).toBe('deepseek');
  });

  it('clears the upstream name when the connection moves to a named provider', async () => {
    const user = userEvent.setup();
    mockGetConnections.mockResolvedValue([makeConnection({ providerId: 'custom', providerName: 'deepseek' })]);
    renderEdit();
    await waitFor(() => expect(screen.queryByText('Edit connection')).not.toBeNull());

    await user.click(screen.getByRole('button', { name: 'OpenAI' }));
    await user.click(screen.getByRole('button', { name: /^save$/i }));

    await waitFor(() => expect(mockUpdateConnection).toHaveBeenCalledWith('c1', expect.objectContaining({
      providerId: 'openai', providerName: '',
    })));
  });
});

describe('ConnectionFormPage — catalog models (ROUT-437)', () => {
  const boxLabel = /Load models from the catalog/;

  it('defaults the catalog checkbox on for openai and off for ollama', async () => {
    mockGetDescriptors.mockResolvedValue([makeDescriptor(), makeDescriptor({ id: 'ollama', label: 'Ollama' })]);
    const user = userEvent.setup();
    renderNew();
    await waitFor(() => expect((screen.getByLabelText(boxLabel) as HTMLInputElement).checked).toBe(true));
    await user.click(screen.getByRole('button', { name: 'Ollama' }));
    expect((screen.getByLabelText(boxLabel) as HTMLInputElement).checked).toBe(false);
  });

  it('sends catalogSync and lands on the filtered models page with the loaded count', async () => {
    mockCreateConnection.mockResolvedValue({ ...makeConnection({ id: 'c-new' }), sync: { added: ['a', 'b'], unavailable: [], restored: [], skipped: [], catalogAvailable: true } });
    const user = userEvent.setup();
    renderNew();
    await waitFor(() => expect(screen.queryByText('Add connection')).not.toBeNull());
    await user.click(screen.getByRole('button', { name: /^create$/i }));
    await waitFor(() => expect(mockCreateConnection).toHaveBeenCalledWith(expect.objectContaining({ catalogSync: true })));
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/dashboard/models?connection=c-new&loaded=2', { replace: true }));
  });

  it('lands on the filtered models page, without a notice, when nothing was loaded', async () => {
    mockCreateConnection.mockResolvedValue({ ...makeConnection({ id: 'c-new' }), sync: { added: [], unavailable: [], restored: [], skipped: [], catalogAvailable: false } });
    const user = userEvent.setup();
    renderNew();
    await waitFor(() => expect(screen.queryByText('Add connection')).not.toBeNull());
    await user.click(screen.getByRole('button', { name: /^create$/i }));
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/dashboard/models?connection=c-new', { replace: true }));
  });

  it('edit prefills the stored flag (absent = off)', async () => {
    renderEdit();
    await waitFor(() => expect(screen.queryByText('Edit connection')).not.toBeNull());
    expect((screen.getByLabelText(boxLabel) as HTMLInputElement).checked).toBe(false);
  });
});

describe('ConnectionFormPage — quota-based flag (ROUT-1059)', () => {
  it('leaves the flag automatic by default and saves an explicit Yes as true', async () => {
    const user = userEvent.setup();
    renderEdit();
    await waitFor(() => expect(screen.queryByText('Edit connection')).not.toBeNull());
    const group = screen.getByRole('radiogroup', { name: 'Quota-based models' });
    expect(within(group).getByRole('radio', { name: 'Automatic' }).getAttribute('aria-checked')).toBe('true');
    await user.click(within(group).getByRole('radio', { name: 'Yes' }));
    await user.click(screen.getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(mockUpdateConnection).toHaveBeenCalledWith('c1', expect.objectContaining({ quotaBased: true })));
  });

  it('sends null when the stored flag is cleared back to Automatic', async () => {
    const user = userEvent.setup();
    renderEdit();
    await waitFor(() => expect(screen.queryByText('Edit connection')).not.toBeNull());
    const group = screen.getByRole('radiogroup', { name: 'Quota-based models' });
    await user.click(within(group).getByRole('radio', { name: 'No' }));
    await user.click(within(group).getByRole('radio', { name: 'Automatic' }));
    await user.click(screen.getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(mockUpdateConnection).toHaveBeenCalledWith('c1', expect.objectContaining({ quotaBased: null })));
  });
});

describe('ConnectionFormPage — quota readings live on the connection page (ROUT-1278)', () => {
  it('the edit form keeps the quota settings and no longer shows the current readings or a pause', async () => {
    renderEdit();
    await waitFor(() => expect(screen.queryByText('Edit connection')).not.toBeNull());
    expect(screen.queryByText('Quota')).toBeNull();
    expect(screen.queryByTestId('connection-pause')).toBeNull();
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.queryByText(/Loading readings/)).toBeNull();
    const note = screen.getByText(/Current readings and any provider-limit pause are on the/).closest('.form-note') as HTMLElement;
    expect(within(note).getByRole('link', { name: 'connection page' }).getAttribute('href')).toBe('/dashboard/connections/c1');
  });
});

describe('ConnectionFormPage — equivalent cost for Cheapest (ROUT-1061)', () => {
  const sub = (over: Record<string, unknown> = {}) => makeConnection({ providerId: 'anthropic-oauth', label: 'Sub', ...over });
  const section = () => screen.queryByTestId('advanced-settings-quota-cost');
  const toggle = () => within(section()!).getByRole('button', { name: 'Advanced settings' });
  const input = () => screen.getByLabelText('Input, USD per 1M tokens') as HTMLInputElement;
  const output = () => screen.getByLabelText('Output, USD per 1M tokens') as HTMLInputElement;
  const save = (user: ReturnType<typeof userEvent.setup>) => user.click(screen.getByRole('button', { name: /^Save/ }));
  async function open(over: Record<string, unknown> = {}) {
    mockGetConnections.mockResolvedValue([sub(over)]);
    renderEdit();
    await waitFor(() => expect(screen.queryByText('Edit connection')).not.toBeNull());
    return userEvent.setup();
  }

  afterEach(() => { denied.length = 0; });

  it('is not offered on a pay-per-use connection, and appears when it is marked quota-based', async () => {
    const user = await open({ providerId: 'openai' });
    expect(section()).toBeNull();
    await user.click(within(screen.getByRole('radiogroup', { name: 'Quota-based models' })).getByRole('radio', { name: 'Yes' }));
    expect(section()).not.toBeNull();
  });

  it('is closed by default on a quota connection and saves null while empty', async () => {
    const user = await open();
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    await save(user);
    await waitFor(() => expect(mockUpdateConnection).toHaveBeenCalledWith('c1', expect.objectContaining({ quotaCost: null })));
  });

  it('saves both prices as numbers, accepting a decimal comma and keeping 0', async () => {
    const user = await open();
    await user.click(toggle());
    expect(input().placeholder).toBe('list price');
    await user.type(input(), '0');
    await user.type(output(), '75,5');
    await save(user);
    await waitFor(() => expect(mockUpdateConnection).toHaveBeenCalledWith('c1', expect.objectContaining({ quotaCost: { inputPerMillion: 0, outputPerMillion: 75.5 } })));
  });

  it('opens on a stored value, even on a connection that is no longer quota-based, and clearing both removes it', async () => {
    const user = await open({ providerId: 'openai', quotaCost: { inputPerMillion: 15, outputPerMillion: 75 } });
    expect(input().value).toBe('15');
    await user.clear(input());
    await user.clear(output());
    await save(user);
    await waitFor(() => expect(mockUpdateConnection).toHaveBeenCalledWith('c1', expect.objectContaining({ quotaCost: null })));
  });

  it('refuses one price alone: error under the empty field, section reopened, nothing saved', async () => {
    const user = await open();
    await user.click(toggle());
    await user.type(input(), '10');
    expect(screen.queryByText('Enter both prices, or leave both empty.')).toBeNull();
    await user.click(toggle());
    await save(user);
    expect(await screen.findByText('Enter both prices, or leave both empty.')).toBeTruthy();
    expect(output().getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByText('Check the equivalent cost under advanced settings.')).toBeTruthy();
    expect(mockUpdateConnection).not.toHaveBeenCalled();
  });

  it.each(['-1', 'abc'])('refuses %s as a price', async (bad) => {
    const user = await open();
    await user.click(toggle());
    await user.type(input(), bad);
    await user.type(output(), '1');
    expect(screen.getByText('Enter a number of 0 or more.')).toBeTruthy();
    await save(user);
    expect(mockUpdateConnection).not.toHaveBeenCalled();
  });

  it('shows the message of the service under the rejected field', async () => {
    mockUpdateConnection.mockRejectedValue(Object.assign(new Error('Invalid connection'), { fields: [{ path: 'quotaCost.outputPerMillion', message: 'Too big' }] }));
    const user = await open({ quotaCost: { inputPerMillion: 1, outputPerMillion: 2 } });
    await save(user);
    expect(await screen.findByText('Too big')).toBeTruthy();
    await user.type(output(), '3');
    expect(screen.queryByText('Too big')).toBeNull();
  });

  it('sends it when creating a quota connection', async () => {
    mockGetDescriptors.mockResolvedValue([makeDescriptor({ id: 'anthropic-oauth', label: 'Claude subscription', supportLevel: 'oauth' })]);
    mockGetConnections.mockResolvedValue([]);
    renderNew();
    await waitFor(() => expect(section()).not.toBeNull());
    const user = userEvent.setup();
    await user.click(toggle());
    await user.type(input(), '15');
    await user.type(output(), '75');
    await user.type(document.querySelector('input[type="password"]') as HTMLInputElement, 'sk-ant-oat01-x');
    await user.click(screen.getByRole('button', { name: /create/i }));
    await waitFor(() => expect(mockCreateConnection).toHaveBeenCalledWith(expect.objectContaining({ quotaCost: { inputPerMillion: 15, outputPerMillion: 75 } })));
  });

  it('read-only: the section is open so the value can be read, the fields are locked and there is no save', async () => {
    denied.push('connections:manage');
    await open({ quotaCost: { inputPerMillion: 15, outputPerMillion: 75 } });
    expect(input().value).toBe('15');
    expect(input().disabled).toBe(true);
    expect(screen.queryByRole('button', { name: /^Save/ })).toBeNull();
  });
});

describe('ConnectionFormPage — read-only without connections:manage (ROUT-767)', () => {
  afterEach(() => { denied.length = 0; });

  it('locks every field, hides save and says why; cancel still works', async () => {
    denied.push('connections:manage');
    renderEdit();
    await waitFor(() => expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('My OpenAI'));
    expect((await screen.findByRole('note', {}, { timeout: 15000 })).textContent).toContain('connections:manage');
    // the browser disables every control inside a disabled fieldset (jsdom does not report it)
    expect(screen.getByLabelText('Name').closest('fieldset')?.disabled).toBe(true);
    expect((screen.getByLabelText('Enabled') as HTMLInputElement).matches(':disabled')).toBe(true);
    expect(screen.queryByRole('button', { name: /save/i })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /cancel/i }));
    expect(mockNavigate).toHaveBeenCalledWith('/dashboard/connections/c1');
  }, 30000);

  it('creation without manage but with read: permission empty-state, no form, no fetch', async () => {
    denied.push('connections:manage');
    renderNew();
    expect(screen.getByText(/requires connections:manage/)).not.toBeNull();
    expect(screen.queryByLabelText('Name')).toBeNull();
    expect(mockGetConnections).not.toHaveBeenCalled();
  });

  it('creation without read and manage: the "no permission to view connections" empty-state', async () => {
    denied.push('connections:manage', 'connections:read');
    renderNew();
    expect(screen.getByText(/permission to view connections/i)).not.toBeNull();
    expect(screen.queryByLabelText('Name')).toBeNull();
    expect(mockGetConnections).not.toHaveBeenCalled();
  });
});

describe('ConnectionFormPage — dedicated page, back to the connection (ROUT-835)', () => {
  it('edit: no side panel, page header present, save opens the models of the connection', async () => {
    renderEdit();
    await waitFor(() => expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('My OpenAI'));
    expect(document.querySelector('.page-header')).not.toBeNull();
    expect(document.querySelector('.drawer')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /save/i }));
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/dashboard/models?connection=c1', { replace: true }));
  });

  it('create: save opens the models of the new connection', async () => {
    renderNew();
    await waitFor(() => expect(screen.queryByLabelText('Name')).not.toBeNull());
    await userEvent.click(screen.getByRole('button', { name: /create/i }));
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/dashboard/models?connection=c-new', { replace: true }));
  });
});

describe('ConnectionFormPage — OAuth token with spaces (ROUT-935)', () => {
  it('shows the reason under the token field and keeps Save disabled while the token has a space inside', async () => {
    mockGetDescriptors.mockResolvedValue([makeDescriptor({ id: 'anthropic-oauth', label: 'Anthropic (OAuth)', supportLevel: 'oauth' })]);
    mockGetConnections.mockResolvedValue([makeConnection({ id: 'c1', providerId: 'anthropic-oauth', label: 'Claude' })]);
    const user = userEvent.setup();
    const { container } = renderEdit('c1');
    await waitFor(() => expect(screen.queryByText('Add connection')).toBeNull());

    const token = container.querySelector('input[name="apiKey"]') as HTMLInputElement;
    await user.type(token, 'sk-ant-oat01-abc def');

    expect(screen.getByText(/has spaces or line breaks inside/i)).not.toBeNull();
    expect((screen.getByRole('button', { name: /save/i }) as HTMLButtonElement).disabled).toBe(true);
    expect(mockUpdateConnection).not.toHaveBeenCalled();
  });

  it('shows the server message on the token field when the service refuses the token', async () => {
    mockGetDescriptors.mockResolvedValue([makeDescriptor({ id: 'anthropic-oauth', label: 'Anthropic (OAuth)', supportLevel: 'oauth' })]);
    mockGetConnections.mockResolvedValue([makeConnection({ id: 'c1', providerId: 'anthropic-oauth', label: 'Claude' })]);
    mockUpdateConnection.mockRejectedValue(Object.assign(new Error('The OAuth token contains spaces'), {
      fields: [{ path: 'credentials.apiKey', message: 'The OAuth token contains spaces' }],
    }));
    const user = userEvent.setup();
    const { container } = renderEdit('c1');
    await waitFor(() => expect(screen.queryByText('Add connection')).toBeNull());

    await user.type(container.querySelector('input[name="apiKey"]') as HTMLInputElement, 'sk-ant-oat01-abc');
    await user.click(screen.getByRole('button', { name: /save/i }));

    await waitFor(() => expect(screen.getByText('The OAuth token contains spaces')).not.toBeNull());
  });
});

describe('ConnectionFormPage — openai-oauth auth.json import refused (ROUT-699)', () => {
  const openai = makeDescriptor({ id: 'openai-oauth', label: 'OpenAI (OAuth)', supportLevel: 'oauth' });
  const refused = (message: string) => Object.assign(new Error(message), { fields: [{ path: 'credentials.apiKey', message }] });
  const cases = [
    ['a missing file', 'The auth file does not exist on the host running Routerly'],
    ['invalid JSON', 'The auth file is not valid JSON'],
    ['an incomplete login', 'The auth file has no ChatGPT login (tokens.access_token and tokens.refresh_token are required)'],
  ] as const;

  it.each(cases)('create with %s shows the server message under the path field and opens nothing', async (_case, message) => {
    mockGetDescriptors.mockResolvedValue([openai]);
    mockCreateConnection.mockRejectedValue(refused(message));
    const user = userEvent.setup();
    const { container } = renderNew();
    const path = await waitFor(() => {
      const input = container.querySelector('input[name="apiKey"]') as HTMLInputElement | null;
      if (!input) throw new Error('not yet');
      return input;
    });
    await user.type(path, '/tmp/t699/auth.json');
    await user.click(screen.getByRole('button', { name: /^create$/i }));

    await waitFor(() => expect(screen.getByText(message)).not.toBeNull());
    expect(mockCreateConnection).toHaveBeenCalledWith(expect.objectContaining({ credentials: expect.objectContaining({ apiKey: '/tmp/t699/auth.json' }) }));
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it.each(cases)('edit with %s shows the server message and stays on the form', async (_case, message) => {
    mockGetDescriptors.mockResolvedValue([openai]);
    mockGetConnections.mockResolvedValue([makeConnection({ id: 'c1', providerId: 'openai-oauth', label: 'chatgpt' })]);
    mockUpdateConnection.mockRejectedValue(refused(message));
    const user = userEvent.setup();
    const { container } = renderEdit('c1');
    await waitFor(() => expect(screen.queryByText('Add connection')).toBeNull());
    const path = await waitFor(() => {
      const input = container.querySelector('input[name="apiKey"]') as HTMLInputElement | null;
      if (!input) throw new Error('not yet');
      return input;
    });
    await user.type(path, '/tmp/t699/auth.json');
    await user.click(screen.getByRole('button', { name: /save/i }));

    await waitFor(() => expect(screen.getByText(message)).not.toBeNull());
    expect(mockNavigate).not.toHaveBeenCalled();
  });
});

describe('ConnectionFormPage — github-copilot (ROUT-655)', () => {
  const copilot = makeDescriptor({ id: 'github-copilot', label: 'GitHub Copilot', supportLevel: 'oauth' });
  const device = { deviceCode: 'dc', userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device', expiresIn: 900, interval: 0 };

  async function open() {
    mockGetDescriptors.mockResolvedValue([copilot]);
    mockCreateConnection.mockResolvedValue({ ...makeConnection({ id: 'c-new' }) });
    vi.mocked(startGithubCopilotDeviceFlow).mockResolvedValue(device);
    renderNew();
    await screen.findByRole('button', { name: /authorize with github/i });
  }
  const createButton = () => screen.getByRole('button', { name: /^create$/i }) as HTMLButtonElement;

  it('keeps Create disabled until authorized, then sends only the authorization id', async () => {
    vi.mocked(pollGithubCopilotDeviceFlow).mockResolvedValue({ status: 'authorized', authorizationId: 'auth-1' });
    await open();
    expect(createButton().disabled).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: /authorize with github/i }));
    await screen.findByText(/Authorized\./);
    await userEvent.click(createButton());
    await waitFor(() => expect(mockCreateConnection).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'github-copilot', credentials: { authorizationId: 'auth-1' },
    })));
  });

  it.each([
    ['denied', 'Authorization denied on GitHub.'],
    ['expired', 'The code expired. Start the authorization again.'],
    ['no_access', 'This account has no access to GitHub Copilot.'],
  ] as const)('says why on %s and lets the user try again', async (status, message) => {
    vi.mocked(pollGithubCopilotDeviceFlow).mockResolvedValue({ status });
    await open();
    await userEvent.click(screen.getByRole('button', { name: /authorize with github/i }));
    expect((await screen.findByRole('alert')).textContent).toBe(message);
    expect((screen.getByRole('button', { name: /authorize with github/i }) as HTMLButtonElement).disabled).toBe(false);
    expect(createButton().disabled).toBe(true);
  });
});

describe('ConnectionFormPage — quota alert thresholds (ROUT-1296)', () => {
  const sub = (over: Record<string, unknown> = {}) => makeConnection({ providerId: 'anthropic-oauth', label: 'Sub', ...over });
  const section = () => screen.getByTestId('advanced-settings-quota');
  const save = (user: ReturnType<typeof userEvent.setup>) => user.click(screen.getByRole('button', { name: /^Save/ }));
  async function open(over: Record<string, unknown> = {}) {
    mockGetConnections.mockResolvedValue([sub(over)]);
    renderEdit();
    await waitFor(() => expect(screen.queryByText('Edit connection')).not.toBeNull());
    return userEvent.setup();
  }
  afterEach(() => { denied.length = 0; });

  it('adds 50 and 80 and saves them with the rest of the quota unchanged', async () => {
    const user = await open({ quota: { freeWindow: 'unified-5h', weights: { output: 5 } } });
    await user.click(screen.getByRole('button', { name: 'Add threshold' }));
    await user.type(screen.getAllByLabelText('Percentage')[0]!, '80');
    await user.click(screen.getByRole('button', { name: 'Add threshold' }));
    await user.type(screen.getAllByLabelText('Percentage')[1]!, '50');
    await save(user);
    await waitFor(() => expect(mockUpdateConnection).toHaveBeenCalledWith('c1', expect.objectContaining({ quota: { freeWindow: 'unified-5h', weights: { output: 5 }, alertAt: [50, 80] } })));
  });

  it('removing every threshold saves the quota without alertAt', async () => {
    const user = await open({ quota: { freeWindow: 'unified-5h', alertAt: [50] } });
    await user.click(screen.getByRole('button', { name: 'Remove threshold' }));
    await save(user);
    await waitFor(() => expect(mockUpdateConnection).toHaveBeenCalledWith('c1', expect.objectContaining({ quota: { freeWindow: 'unified-5h' } })));
  });

  it.each(['0', '101'])('%s shows the error under the field and blocks save', async (v) => {
    const user = await open({ quota: { alertAt: [50] } });
    const input = screen.getAllByLabelText('Percentage')[0]!;
    await user.clear(input);
    await user.type(input, v);
    expect(within(section()).getByRole('alert').textContent).toBe('Enter a whole number from 1 to 100');
    await save(user);
    expect(mockUpdateConnection).not.toHaveBeenCalled();
  });

  it('viewer (no connections:manage): thresholds shown, locked, no add or remove', async () => {
    denied.push('connections:manage');
    await open({ quota: { alertAt: [50] } });
    expect((screen.getAllByLabelText('Percentage')[0] as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Add threshold' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove threshold' })).toBeNull();
  });

  it('a server rejection shows under the field of the rejected value', async () => {
    mockUpdateConnection.mockRejectedValue(Object.assign(new Error('Invalid connection'), { fields: [{ path: 'quota.alertAt.0', message: 'Too low' }] }));
    const user = await open({ quota: { alertAt: [80, 50] } });
    await save(user);
    const rows = await within(section()).findAllByRole('row');
    expect(within(rows[2]!).getByRole('alert').textContent).toBe('Too low');
  });
});

describe('ConnectionFormPage — provider quota read (ROUT-1371)', () => {
  const toggle = () => screen.getByRole('switch', { name: /Read the quota from the provider/ }) as HTMLInputElement;
  const quotaOf = vi.mocked(getConnectionQuota as (id: string) => Promise<unknown>);

  it('on a new connection is locked for a provider with no reader and usable for one with it', async () => {
    mockGetDescriptors.mockResolvedValue([makeDescriptor({ quotaRead: false })]);
    renderNew();
    await waitFor(() => expect(toggle().disabled).toBe(true));
    expect(screen.getByText(/offers no quota endpoint/)).toBeTruthy();
  });

  it('on a new connection of a provider with a reader is usable and off', async () => {
    mockGetDescriptors.mockResolvedValue([makeDescriptor({ id: 'deepseek', label: 'DeepSeek', quotaRead: true })]);
    renderNew();
    await waitFor(() => expect(toggle().disabled).toBe(false));
    expect(toggle().checked).toBe(false);
  });

  it('on a saved connection follows what the server says for it, and sends the choice', async () => {
    const user = userEvent.setup();
    mockGetDescriptors.mockResolvedValue([makeDescriptor({ quotaRead: false })]);
    quotaOf.mockResolvedValue({ windows: [], weights: [], providerRead: { supported: true } });
    renderEdit();
    await waitFor(() => expect(toggle().disabled).toBe(false));
    await user.click(toggle());
    await user.click(screen.getByRole('button', { name: /save/i }));
    await waitFor(() => expect(mockUpdateConnection).toHaveBeenCalledWith('c1', expect.objectContaining({ quota: { provider: { enabled: true } } })));
  });

  it('stays usable when the state of the saved connection cannot be read', async () => {
    mockGetDescriptors.mockResolvedValue([makeDescriptor({ quotaRead: false })]);
    quotaOf.mockRejectedValue(new Error('down'));
    renderEdit();
    await waitFor(() => expect(toggle().disabled).toBe(false));
  });

  it('without connections:manage the switch is locked and Advanced settings are still readable', async () => {
    denied.push('connections:manage');
    mockGetConnections.mockResolvedValue([makeConnection({ quota: { provider: { enabled: true } } })]);
    quotaOf.mockResolvedValue({ windows: [], weights: [], providerRead: { supported: true } });
    renderEdit();
    await waitFor(() => expect(toggle().disabled).toBe(true));
    expect(screen.getByLabelText('Read every (seconds)')).toBeTruthy();
    denied.length = 0;
  });
});

describe('ConnectionFormPage — where saving leads (ROUT-1027)', () => {
  afterEach(() => { denied.length = 0; });

  async function create() {
    renderNew();
    await waitFor(() => expect(screen.queryByLabelText('Name')).not.toBeNull());
    await userEvent.click(screen.getByRole('button', { name: /^create$/i }));
  }

  it('encodes the connection id in the models filter', async () => {
    mockCreateConnection.mockResolvedValue(makeConnection({ id: 'a/b c' }));
    await create();
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/dashboard/models?connection=a%2Fb%20c', { replace: true }));
  });

  it('without model:read it opens the connection page instead', async () => {
    denied.push('model:read');
    await create();
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/dashboard/connections/c-new', { replace: true }));
  });

  it('a completed OpenAI sign-in leads to the models of the connection', async () => {
    mockGetDescriptors.mockResolvedValue([makeDescriptor({ id: 'openai-oauth', label: 'OpenAI OAuth' })]);
    vi.mocked(startOpenAILogin).mockResolvedValue({ loginId: 'l1', status: 'pending', interval: 1, userCode: 'AB-CD', expiresAt: '2030-01-01T00:00:00Z', verificationUrl: 'https://example.test' });
    vi.mocked(getOpenAILogin).mockResolvedValue({ loginId: 'l1', status: 'completed', interval: 1, userCode: 'AB-CD', expiresAt: '2030-01-01T00:00:00Z', verificationUrl: 'https://example.test', connectionId: 'c-oauth' });
    renderNew();
    await waitFor(() => expect(screen.queryByTestId('openai-login-panel')).not.toBeNull());
    await userEvent.click(within(screen.getByTestId('openai-login-panel')).getByRole('button'));
    await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/dashboard/models?connection=c-oauth', { replace: true }), { timeout: 5000 });
  }, 15000);
});
