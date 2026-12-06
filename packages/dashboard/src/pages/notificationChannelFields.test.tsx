import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  isSecretField,
  isMasked,
  targetsHint,
  summariseChannel,
  providerLabel,
  ChannelEditFields,
  RoutingEditFields,
  RecipientsEditFields,
  EventsAndTargetsEditFields,
  getEventOptions,
  getPermOptions,
  getChannelProviderMeta,
} from './notificationChannelFields';
import type { ChannelProvider } from './notificationChannelFields';
import { getRouters } from '../api';
import i18n from '../i18n';

// Real i18n singleton (English resources) so assertions against literal text still hold.
const t = i18n.t.bind(i18n);

const mockGetRouters = vi.mocked(getRouters as (...args: unknown[]) => Promise<unknown>);

// Mock api and MultiSelect so we don't need a full auth context
vi.mock('../api', () => ({
  getRouters: vi.fn().mockResolvedValue([]),
  ALL_PERMISSIONS: [
    'router:read', 'router:write', 'model:read', 'model:write',
    'user:read', 'user:write', 'report:read', 'settings:read',
    'settings:write', 'notification:write', 'token:read', 'token:write',
    'role:write', 'audit:read',
  ],
}));

// ponytail: mock SearchableSelect as a plain <select> so getByDisplayValue tests keep working
vi.mock('../components/SearchableSelect', () => ({
  SearchableSelect: ({
    options,
    value,
    onChange,
    disabled,
  }: {
    options: { value: string; label: string }[];
    value: string;
    onChange: (v: string) => void;
    disabled?: boolean;
  }) => (
    <select value={value} disabled={disabled} onChange={e => onChange(e.target.value)}>
      {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  ),
}));

vi.mock('../components/MultiSelect', () => ({
  MultiSelect: ({
    options,
    value,
    onChange,
    placeholder,
  }: {
    options: { value: string; label: string }[];
    value: string[];
    onChange: (v: string[]) => void;
    placeholder?: string;
  }) => (
    <select
      multiple
      data-testid={`multiselect-${placeholder ?? 'select'}`}
      value={value}
      onChange={e => {
        const selected = Array.from(e.target.selectedOptions).map(o => o.value);
        onChange(selected);
      }}
    >
      {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  ),
}));

// ── Pure function coverage ────────────────────────────────────────────────────

describe('isSecretField', () => {
  it('returns true for a known secret field', () => {
    expect(isSecretField('smtp', 'password')).toBe(true);
  });

  it('returns false for a non-secret field', () => {
    expect(isSecretField('smtp', 'host')).toBe(false);
  });

  it('returns false for unknown provider (falls through ?? [])', () => {
    expect(isSecretField('dashboard', 'anything')).toBe(false);
  });
});

describe('isMasked', () => {
  it('returns true for the redact marker', () => {
    expect(isMasked('********')).toBe(true);
  });

  it('returns false for other values', () => {
    expect(isMasked('secret')).toBe(false);
    expect(isMasked(null)).toBe(false);
    expect(isMasked(undefined)).toBe(false);
  });
});

describe('targetsHint', () => {
  it('returns fixed-endpoint hint for webhook', () => {
    expect(targetsHint('webhook', t)).toContain('endpoint is fixed');
  });

  it('returns fixed-endpoint hint for slack', () => {
    expect(targetsHint('slack', t)).toContain('endpoint is fixed');
  });

  it('returns fixed-endpoint hint for teams', () => {
    expect(targetsHint('teams', t)).toContain('endpoint is fixed');
  });

  it('returns fixed-endpoint hint for pagerduty', () => {
    expect(targetsHint('pagerduty', t)).toContain('endpoint is fixed');
  });

  it('returns fixed-endpoint hint for discord', () => {
    expect(targetsHint('discord', t)).toContain('endpoint is fixed');
  });

  it('returns dashboard inbox hint for dashboard', () => {
    expect(targetsHint('dashboard', t)).toContain('inbox visibility');
  });

  it('returns email hint for email providers', () => {
    expect(targetsHint('smtp', t)).toContain('email');
    expect(targetsHint('ses', t)).toContain('email');
    expect(targetsHint('sendgrid', t)).toContain('email');
  });
});

describe('summariseChannel', () => {
  it('shows "All events" when events is undefined', () => {
    expect(summariseChannel({ provider: 'dashboard' }, t)).toContain('All events');
  });

  it('shows "No events (silent)" for an external channel without events', () => {
    expect(summariseChannel({ provider: 'smtp', events: [] }, t)).toContain('No events (silent)');
    expect(summariseChannel({ provider: 'smtp', events: [] }, t)).not.toContain('All events');
  });

  it('shows "All events" when events is empty', () => {
    expect(summariseChannel({ provider: 'dashboard', events: [] }, t)).toContain('All events');
  });

  it('shows "1 event" for a single event', () => {
    expect(summariseChannel({ events: ['provider.error'] }, t)).toContain('1 event');
  });

  it('shows "2 events" for two events', () => {
    expect(summariseChannel({ events: ['a', 'b'] }, t)).toContain('2 events');
  });

  it('shows "Everyone" when no targets', () => {
    expect(summariseChannel({}, t)).toContain('Everyone');
  });

  it('shows role count in targets', () => {
    expect(summariseChannel({ targets: { roles: ['admin'] } }, t)).toContain('1 role');
  });

  it('shows plural roles', () => {
    expect(summariseChannel({ targets: { roles: ['admin', 'editor'] } }, t)).toContain('2 roles');
  });

  it('shows permission count in targets', () => {
    expect(summariseChannel({ targets: { permissions: ['user:read'] } }, t)).toContain('1 perm');
  });

  it('shows plural permissions', () => {
    expect(summariseChannel({ targets: { permissions: ['user:read', 'model:read'] } }, t)).toContain('2 perms');
  });

  it('shows user count in targets', () => {
    expect(summariseChannel({ targets: { users: ['u1'] } }, t)).toContain('1 user');
  });

  it('shows plural users', () => {
    expect(summariseChannel({ targets: { users: ['u1', 'u2'] } }, t)).toContain('2 users');
  });

  it('combines roles + users', () => {
    const s = summariseChannel({ targets: { roles: ['admin'], users: ['u1', 'u2'] } }, t);
    expect(s).toContain('1 role');
    expect(s).toContain('2 users');
  });
});

describe('providerLabel', () => {
  it('returns label for known provider', () => {
    expect(providerLabel('smtp', t)).toBe('SMTP');
    expect(providerLabel('dashboard', t)).toBe('Dashboard (in-app inbox)');
  });

  it('returns the key itself for unknown provider', () => {
    expect(providerLabel('unknown-provider', t)).toBe('unknown-provider');
  });
});

describe('EVENT_OPTIONS and PERM_OPTIONS', () => {
  it('EVENT_OPTIONS entries have value and label', () => {
    expect(getEventOptions(t).length).toBeGreaterThan(0);
    for (const opt of getEventOptions(t)) {
      expect(typeof opt.value).toBe('string');
      expect(typeof opt.label).toBe('string');
    }
  });

  it('labels the quota consumption event like its quota twins (ROUT-1062)', () => {
    expect(getEventOptions(t).find(o => o.value === 'budget.quota_consumption_high')?.label).toBe('Budget – Quota consumption high');
  });

  it('PERM_OPTIONS entries have value and label', () => {
    expect(getPermOptions(t).length).toBeGreaterThan(0);
    for (const opt of getPermOptions(t)) {
      expect(typeof opt.value).toBe('string');
      expect(typeof opt.label).toBe('string');
    }
  });
});

describe('CHANNEL_PROVIDER_META', () => {
  it('contains all 11 providers', () => {
    expect(getChannelProviderMeta(t).length).toBe(11);
  });
});

// ── ChannelEditFields — all provider branches (lines 454-501, 516-539) ────────

function renderEditFields(provider: ChannelProvider, extraForm: Record<string, unknown> = {}, isEdit = false) {
  const onChange = vi.fn();
  const form: Record<string, unknown> = { provider, ...extraForm };
  render(<ChannelEditFields form={form} onChange={onChange} isEdit={isEdit}
      t={t} />);
  return onChange;
}

describe('ChannelEditFields — dashboard', () => {
  it('shows no-credentials message', () => {
    renderEditFields('dashboard');
    expect(screen.getByText(/No credentials required/)).toBeTruthy();
  });
});

describe('ChannelEditFields — smtp (lines 448-472)', () => {
  it('renders all smtp fields', () => {
    renderEditFields('smtp', { fromAddress: 'a@b.com', port: 587, secure: false });
    expect(screen.getByPlaceholderText('smtp.example.com')).toBeTruthy();
    expect(screen.getByText('Use TLS / SSL')).toBeTruthy();
    expect(screen.getByText(/STARTTLS/)).toBeTruthy();
  });

  it('shows direct SSL label when secure=true', () => {
    renderEditFields('smtp', { fromAddress: 'a@b.com', port: 465, secure: true });
    expect(screen.getByText(/direct SSL/)).toBeTruthy();
  });

  it('onChange fires on TLS checkbox toggle', async () => {
    const onChange = vi.fn();
    render(<ChannelEditFields form={{ provider: 'smtp', fromAddress: 'a@b.com', secure: false }} onChange={onChange} isEdit={false}
      t={t} />);
    const tlsCheckbox = document.getElementById('smtp-tls') as HTMLInputElement;
    await userEvent.click(tlsCheckbox);
    expect(onChange).toHaveBeenCalledWith('secure', true);
  });

  it('onChange fires on host input change', async () => {
    const onChange = vi.fn();
    render(<ChannelEditFields form={{ provider: 'smtp', fromAddress: 'a@b.com', secure: false }} onChange={onChange} isEdit={false}
      t={t} />);
    const hostInput = screen.getByPlaceholderText('smtp.example.com');
    await userEvent.type(hostInput, 'm');
    expect(onChange).toHaveBeenCalled();
  });

  it('shows "Leave blank to keep current" placeholder for password in edit mode', () => {
    renderEditFields('smtp', { fromAddress: 'a@b.com', secure: false }, true);
    const pwInput = document.querySelector('input[type="password"]') as HTMLInputElement;
    expect(pwInput?.placeholder).toBe('Leave blank to keep current');
  });
});

describe('ChannelEditFields — ses (lines 474-484)', () => {
  it('renders ses fields', () => {
    renderEditFields('ses', { fromAddress: 'a@b.com' });
    expect(screen.getByPlaceholderText('us-east-1')).toBeTruthy();
    expect(screen.getByText(/IAM instance role/)).toBeTruthy();
  });
});

describe('ChannelEditFields — sendgrid (lines 486-491)', () => {
  it('renders sendgrid API key field', () => {
    renderEditFields('sendgrid', { fromAddress: 'a@b.com' });
    expect(screen.getByText('API key')).toBeTruthy();
  });
});

describe('ChannelEditFields — azure (lines 493-498)', () => {
  it('renders azure connection string field', () => {
    renderEditFields('azure', { fromAddress: 'a@b.com' });
    expect(screen.getByText('Connection string')).toBeTruthy();
  });
});

describe('ChannelEditFields — google (lines 500-508)', () => {
  it('renders google fields', () => {
    renderEditFields('google', { fromAddress: 'a@b.com' });
    expect(screen.getByText('Client ID')).toBeTruthy();
    expect(screen.getByText('Client secret')).toBeTruthy();
    expect(screen.getByText('Refresh token')).toBeTruthy();
  });
});

describe('ChannelEditFields — webhook (lines 509-523)', () => {
  it('renders webhook URL and method select', () => {
    renderEditFields('webhook');
    expect(screen.getByPlaceholderText('https://example.com/webhook')).toBeTruthy();
    expect(screen.getByText('Method')).toBeTruthy();
    const methodSelect = screen.getByDisplayValue('POST');
    expect(methodSelect).toBeTruthy();
  });

  it('onChange fires when method select changes', async () => {
    const onChange = vi.fn();
    render(<ChannelEditFields form={{ provider: 'webhook' }} onChange={onChange} isEdit={false}
      t={t} />);
    const methodSelect = screen.getByDisplayValue('POST');
    await userEvent.selectOptions(methodSelect, 'GET');
    expect(onChange).toHaveBeenCalledWith('method', 'GET');
  });
});

describe('ChannelEditFields — remove optional secret', () => {
  it('webhook edit: Remove secret sends null, Undo restores empty', async () => {
    const onChange = renderEditFields('webhook', {}, true);
    await userEvent.click(screen.getByRole('button', { name: 'Remove secret' }));
    expect(onChange).toHaveBeenCalledWith('secret', null);
  });

  it('shows Undo and disables the input while removal is pending', async () => {
    const onChange = renderEditFields('webhook', { secret: null }, true);
    expect(screen.getByPlaceholderText('Will be removed on save')).toHaveProperty('disabled', true);
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(onChange).toHaveBeenCalledWith('secret', '');
  });

  it('no Remove secret button on create or for required secrets', () => {
    renderEditFields('webhook', {}, false);
    expect(screen.queryByRole('button', { name: 'Remove secret' })).toBeNull();
  });

  it('no Remove secret button for slack bot token', () => {
    renderEditFields('slack', {}, true);
    expect(screen.queryByRole('button', { name: 'Remove secret' })).toBeNull();
  });
});

describe('ChannelEditFields — slack (lines 525-530)', () => {
  it('renders slack bot token and channel id fields', () => {
    renderEditFields('slack');
    expect(screen.getByText('Bot token')).toBeTruthy();
    expect(screen.getByPlaceholderText('C1234567890')).toBeTruthy();
  });
});

describe('ChannelEditFields — teams (lines 532)', () => {
  it('renders teams webhook URL field', () => {
    renderEditFields('teams');
    const pwInput = document.querySelector('input[type="password"]') as HTMLInputElement;
    expect(pwInput).toBeTruthy();
    expect(pwInput.placeholder).toContain('outlook.office.com');
  });
});

describe('ChannelEditFields — pagerduty (line 534)', () => {
  it('renders pagerduty integration key field', () => {
    renderEditFields('pagerduty');
    const pwInput = document.querySelector('input[type="password"]') as HTMLInputElement;
    expect(pwInput).toBeTruthy();
    expect(pwInput.placeholder).toContain('32-character');
  });
});

describe('ChannelEditFields — discord (line 536)', () => {
  it('renders discord webhook URL field', () => {
    renderEditFields('discord');
    const pwInput = document.querySelector('input[type="password"]') as HTMLInputElement;
    expect(pwInput).toBeTruthy();
    expect(pwInput.placeholder).toContain('discord.com');
  });
});

describe('ChannelEditFields — default (unknown provider)', () => {
  it('renders null for unknown provider', () => {
    const { container } = render(
      <ChannelEditFields form={{ provider: 'unknown' as ChannelProvider }} onChange={vi.fn()} isEdit={false}
      t={t} />
    );
    expect(container.textContent).toBe('');
  });
});

// ── EmailBaseFields branches — webhook/dashboard skip from-address ─────────────

describe('ChannelEditFields — EmailBaseFields skips for webhook/dashboard', () => {
  it('webhook does not render From address', () => {
    renderEditFields('webhook');
    expect(screen.queryByLabelText(/From address/)).toBeNull();
  });

  it('dashboard does not render From address', () => {
    renderEditFields('dashboard');
    expect(screen.queryByLabelText(/From address/)).toBeNull();
  });
});

// ── EditInput onChange branches ────────────────────────────────────────────────

describe('ChannelEditFields — EditInput optional field clears to undefined', () => {
  it('clearing an optional field (fromName) calls onChange with undefined', async () => {
    const onChange = vi.fn();
    render(<ChannelEditFields
      form={{ provider: 'smtp', fromAddress: 'a@b.com', fromName: 'Routerly', secure: false }}
      onChange={onChange}
      isEdit={false}
      t={t}
    />);
    const fromNameInput = screen.getByPlaceholderText('Routerly');
    await userEvent.clear(fromNameInput);
    // clearing optional field → onChange called with undefined
    expect(onChange).toHaveBeenCalledWith('fromName', undefined);
  });
});

// ── RoutingEditFields ─────────────────────────────────────────────────────────

describe('RoutingEditFields', () => {
  beforeEach(() => {
    mockGetRouters.mockResolvedValue([
      { id: 'p1', name: 'Router 1' },
      { id: 'p2', name: 'Router 2' },
    ]);
  });

  it('renders events, routers, and cooldown sections', async () => {
    render(<RoutingEditFields form={{ events: [], cooldownSeconds: 0 }} onChange={vi.fn()}
      t={t} />);
    expect(screen.getByText('Events')).toBeTruthy();
    expect(screen.getByText('Routers')).toBeTruthy();
    expect(screen.getByText('Cooldown')).toBeTruthy();
  });

  it('onChange fires when events MultiSelect changes', async () => {
    const onChange = vi.fn();
    render(<RoutingEditFields form={{ provider: 'dashboard', events: [] }} onChange={onChange}
      t={t} />);
    const evSelect = screen.getByTestId('multiselect-All events (leave empty for all)') as HTMLSelectElement;
    await userEvent.selectOptions(evSelect, ['provider.error']);
    expect(onChange).toHaveBeenCalledWith('events', ['provider.error']);
  });

  it('external channel: placeholder and hint say no events = silent', () => {
    render(<RoutingEditFields form={{ provider: 'smtp' }} onChange={vi.fn()} t={t} />);
    expect(screen.getByTestId('multiselect-No events selected: this channel receives nothing (leave empty to disable).')).toBeTruthy();
    expect(screen.getByText(/stays silent/)).toBeTruthy();
  });

  it('external channel with events selected: no "stays silent" hint', () => {
    render(<RoutingEditFields form={{ provider: 'smtp', events: ['provider.error'] }} onChange={vi.fn()} t={t} />);
    expect(screen.queryByText(/stays silent/)).toBeNull();
  });

  it('onChange passes undefined when events cleared', async () => {
    const onChange = vi.fn();
    render(<RoutingEditFields form={{ provider: 'dashboard', events: ['provider.error'] }} onChange={onChange}
      t={t} />);
    const evSelect = screen.getByTestId('multiselect-All events (leave empty for all)') as HTMLSelectElement;
    // Deselect all by selecting nothing
    await userEvent.deselectOptions(evSelect, ['provider.error']);
    expect(onChange).toHaveBeenCalledWith('events', undefined);
  });

  it('cooldown onChange fires and sets undefined when <= 0', async () => {
    const onChange = vi.fn();
    render(<RoutingEditFields form={{ cooldownSeconds: 60 }} onChange={onChange}
      t={t} />);
    const numInput = screen.getByPlaceholderText('0');
    await userEvent.clear(numInput);
    await userEvent.type(numInput, '0');
    expect(onChange).toHaveBeenCalledWith('cooldownSeconds', undefined);
  });

  it('cooldown onChange sets value when > 0', async () => {
    const onChange = vi.fn();
    render(<RoutingEditFields form={{ cooldownSeconds: 0 }} onChange={onChange}
      t={t} />);
    const numInput = screen.getByPlaceholderText('0');
    await userEvent.clear(numInput);
    await userEvent.type(numInput, '3');
    expect(onChange).toHaveBeenCalledWith('cooldownSeconds', 3);
  });

  it('shows loaded routers in multiselect', async () => {
    render(<RoutingEditFields form={{ events: [], routers: [] }} onChange={vi.fn()}
      t={t} />);
    await waitFor(() => {
      const projSelect = screen.getByTestId('multiselect-All routers (leave empty for all)') as HTMLSelectElement;
      expect(projSelect.options.length).toBeGreaterThan(0);
    });
  });
});

// ── RecipientsEditFields ──────────────────────────────────────────────────────

describe('RecipientsEditFields', () => {
  const roles = [{ id: 'r1', name: 'Admin' }, { id: 'r2', name: 'Editor' }] as unknown as import('../api').Role[];
  const users = [{ id: 'u1', email: 'alice@example.com' }] as unknown as import('../api').User[];

  it('renders roles, permissions, and users sections', () => {
    render(<RecipientsEditFields
      form={{ provider: 'smtp', targets: {} }}
      onChange={vi.fn()}
      roles={roles}
      users={users}
      t={t}
    />);
    expect(screen.getByText('Recipients / Targets')).toBeTruthy();
    expect(screen.getByText('Roles')).toBeTruthy();
    expect(screen.getByText('Permissions')).toBeTruthy();
    expect(screen.getByText('Individual users')).toBeTruthy();
  });

  it('shows email hint for smtp provider', () => {
    render(<RecipientsEditFields
      form={{ provider: 'smtp', targets: {} }}
      onChange={vi.fn()}
      roles={[]}
      users={[]}
      t={t}
    />);
    expect(screen.getByText(/email/)).toBeTruthy();
  });

  it('shows dashboard hint for dashboard provider', () => {
    render(<RecipientsEditFields
      form={{ provider: 'dashboard', targets: {} }}
      onChange={vi.fn()}
      roles={[]}
      users={[]}
      t={t}
    />);
    expect(screen.getByText(/inbox visibility/)).toBeTruthy();
  });

  it('shows fixed-endpoint hint for webhook provider', () => {
    render(<RecipientsEditFields
      form={{ provider: 'webhook', targets: {} }}
      onChange={vi.fn()}
      roles={[]}
      users={[]}
      t={t}
    />);
    expect(screen.getByText(/endpoint is fixed/)).toBeTruthy();
  });

  it('onChange fires when roles MultiSelect changes', async () => {
    const onChange = vi.fn();
    render(<RecipientsEditFields
      form={{ provider: 'smtp', targets: {} }}
      onChange={onChange}
      roles={roles}
      users={[]}
      t={t}
    />);
    const roleSelect = screen.getByTestId('multiselect-All roles (everyone)') as HTMLSelectElement;
    await userEvent.selectOptions(roleSelect, ['r1']);
    expect(onChange).toHaveBeenCalledWith('targets', expect.objectContaining({ roles: ['r1'] }));
  });

  it('onChange passes undefined for roles when cleared', async () => {
    const onChange = vi.fn();
    render(<RecipientsEditFields
      form={{ provider: 'smtp', targets: { roles: ['r1'] } }}
      onChange={onChange}
      roles={roles}
      users={[]}
      t={t}
    />);
    const roleSelect = screen.getByTestId('multiselect-All roles (everyone)') as HTMLSelectElement;
    await userEvent.deselectOptions(roleSelect, ['r1']);
    expect(onChange).toHaveBeenCalledWith('targets', expect.objectContaining({ roles: undefined }));
  });

  it('onChange fires when users MultiSelect changes', async () => {
    const onChange = vi.fn();
    render(<RecipientsEditFields
      form={{ provider: 'smtp', targets: {} }}
      onChange={onChange}
      roles={[]}
      users={users}
      t={t}
    />);
    const userSelect = screen.getByTestId('multiselect-All users (everyone)') as HTMLSelectElement;
    await userEvent.selectOptions(userSelect, ['u1']);
    expect(onChange).toHaveBeenCalledWith('targets', expect.objectContaining({ users: ['u1'] }));
  });
});

// ── EventsAndTargetsEditFields (backward-compat wrapper) ─────────────────────

describe('EventsAndTargetsEditFields', () => {
  it('renders both Routing and Recipients sections', () => {
    render(<EventsAndTargetsEditFields
      form={{ provider: 'smtp', targets: {} }}
      onChange={vi.fn()}
      roles={[]}
      users={[]}
      t={t}
    />);
    expect(screen.getByText('Events')).toBeTruthy();
    expect(screen.getByText('Recipients / Targets')).toBeTruthy();
  });
});

// ── SecretEditInput onChange (line 280) ───────────────────────────────────────

describe('ChannelEditFields — SecretEditInput onChange fires', () => {
  it('typing in smtp password secret field triggers onChange', async () => {
    const onChange = vi.fn();
    render(<ChannelEditFields
      form={{ provider: 'smtp', fromAddress: 'a@b.com', secure: false }}
      onChange={onChange}
      isEdit={false}
      t={t}
    />);
    const pwInput = document.querySelector('input[type="password"]') as HTMLInputElement;
    await userEvent.type(pwInput, 'secret');
    expect(onChange).toHaveBeenCalledWith('password', expect.any(String));
  });
});

// ── EmailBaseFields fromAddress onChange (line 297) ──────────────────────────

describe('ChannelEditFields — EmailBaseFields fromAddress onChange fires', () => {
  it('typing in fromAddress triggers onChange', async () => {
    const onChange = vi.fn();
    render(<ChannelEditFields
      form={{ provider: 'smtp', fromAddress: '', secure: false }}
      onChange={onChange}
      isEdit={false}
      t={t}
    />);
    const fromInput = screen.getByPlaceholderText('noreply@example.com') as HTMLInputElement;
    await userEvent.type(fromInput, 'test@example.com');
    expect(onChange).toHaveBeenCalledWith('fromAddress', expect.any(String));
  });
});

// ── RoutingEditFields routers onChange (line 347) ───────────────────────────

describe('RoutingEditFields — routers MultiSelect onChange fires', () => {
  beforeEach(() => {
    mockGetRouters.mockResolvedValue([
      { id: 'p1', name: 'Router 1' },
    ]);
  });

  it('selecting a router fires onChange with router id', async () => {
    const onChange = vi.fn();
    render(<RoutingEditFields form={{ events: [], routers: [] }} onChange={onChange}
      t={t} />);
    await waitFor(() => {
      const projSelect = screen.getByTestId('multiselect-All routers (leave empty for all)') as HTMLSelectElement;
      expect(projSelect.options.length).toBeGreaterThan(0);
    });
    const projSelect = screen.getByTestId('multiselect-All routers (leave empty for all)') as HTMLSelectElement;
    await userEvent.selectOptions(projSelect, ['p1']);
    expect(onChange).toHaveBeenCalledWith('routers', ['p1']);
  });

  it('deselecting all routers fires onChange with undefined', async () => {
    const onChange = vi.fn();
    render(<RoutingEditFields form={{ events: [], routers: ['p1'] }} onChange={onChange}
      t={t} />);
    await waitFor(() => {
      const projSelect = screen.getByTestId('multiselect-All routers (leave empty for all)') as HTMLSelectElement;
      expect(projSelect.options.length).toBeGreaterThan(0);
    });
    const projSelect = screen.getByTestId('multiselect-All routers (leave empty for all)') as HTMLSelectElement;
    await userEvent.deselectOptions(projSelect, ['p1']);
    expect(onChange).toHaveBeenCalledWith('routers', undefined);
  });
});

// ── RecipientsEditFields permissions onChange (line 406) ─────────────────────

describe('RecipientsEditFields — permissions MultiSelect onChange fires', () => {
  it('selecting a permission fires onChange', async () => {
    const onChange = vi.fn();
    render(<RecipientsEditFields
      form={{ provider: 'smtp', targets: {} }}
      onChange={onChange}
      roles={[]}
      users={[]}
      t={t}
    />);
    const permSelect = screen.getByTestId('multiselect-All permissions (everyone)') as HTMLSelectElement;
    await userEvent.selectOptions(permSelect, ['router:read']);
    expect(onChange).toHaveBeenCalledWith('targets', expect.objectContaining({ permissions: ['router:read'] }));
  });

  it('clearing permissions fires onChange with undefined', async () => {
    const onChange = vi.fn();
    render(<RecipientsEditFields
      form={{ provider: 'smtp', targets: { permissions: ['router:read'] } }}
      onChange={onChange}
      roles={[]}
      users={[]}
      t={t}
    />);
    const permSelect = screen.getByTestId('multiselect-All permissions (everyone)') as HTMLSelectElement;
    await userEvent.deselectOptions(permSelect, ['router:read']);
    expect(onChange).toHaveBeenCalledWith('targets', expect.objectContaining({ permissions: undefined }));
  });
});

// ── ChannelEditFields smtp port onChange (line 454) ──────────────────────────

describe('ChannelEditFields — smtp port field onChange fires', () => {
  it('changing port triggers onChange with Number value', async () => {
    const onChange = vi.fn();
    render(<ChannelEditFields
      form={{ provider: 'smtp', fromAddress: 'a@b.com', secure: false, port: 587 }}
      onChange={onChange}
      isEdit={false}
      t={t}
    />);
    // Port input: type="number", value derived from form.port
    const portInput = document.querySelector('input[type="number"]') as HTMLInputElement;
    await userEvent.clear(portInput);
    await userEvent.type(portInput, '465');
    expect(onChange).toHaveBeenCalledWith('port', expect.any(Number));
  });
});

// ── RecipientsEditFields — targets undefined (targets ?? {} branch) ───────────

describe('RecipientsEditFields — targets undefined', () => {
  it('renders without crashing when targets is not set in form', () => {
    render(<RecipientsEditFields
      form={{ provider: 'smtp' }}
      onChange={vi.fn()}
      roles={[]}
      users={[{ id: 'u1', email: 'a@b.com' }] as unknown as import('../api').User[]}
      t={t}
    />);
    expect(screen.getByText('Recipients / Targets')).toBeTruthy();
  });

  it('renders without crashing when targets has no users key', () => {
    render(<RecipientsEditFields
      form={{ provider: 'smtp', targets: { roles: ['r1'] } }}
      onChange={vi.fn()}
      roles={[{ id: 'r1', name: 'Admin' }] as unknown as import('../api').Role[]}
      users={[{ id: 'u1', email: 'a@b.com' }] as unknown as import('../api').User[]}
      t={t}
    />);
    expect(screen.getByText('Individual users')).toBeTruthy();
  });
});

// ── EditInput optional-clear branch (L261 required=false → undefined) ─────────

describe('ChannelEditFields — EditInput clears optional field to undefined', () => {
  it('clearing the optional username field calls onChange with undefined', async () => {
    const onChange = vi.fn();
    render(<ChannelEditFields
      form={{ provider: 'smtp', fromAddress: 'a@b.com', secure: false, username: 'admin' }}
      onChange={onChange}
      isEdit={false}
      t={t}
    />);
    // Username is optional EditInput — clearing it to empty string triggers required=false path
    const usernameInput = screen.getByDisplayValue('admin') as HTMLInputElement;
    await userEvent.clear(usernameInput);
    expect(onChange).toHaveBeenCalledWith('username', undefined);
  });
});

// ── RecipientsEditFields — deselect all users → undefined ────────────────────

describe('RecipientsEditFields — deselect all users fires onChange with undefined', () => {
  it('clearing all users calls onChange with users: undefined', async () => {
    const onChange = vi.fn();
    render(<RecipientsEditFields
      form={{ provider: 'smtp', targets: { users: ['u1'] } }}
      onChange={onChange}
      roles={[]}
      users={[{ id: 'u1', email: 'alice@example.com' }] as unknown as import('../api').User[]}
      t={t}
    />);
    const userSelect = screen.getByTestId('multiselect-All users (everyone)') as HTMLSelectElement;
    await userEvent.deselectOptions(userSelect, ['u1']);
    expect(onChange).toHaveBeenCalledWith('targets', expect.objectContaining({ users: undefined }));
  });
});
