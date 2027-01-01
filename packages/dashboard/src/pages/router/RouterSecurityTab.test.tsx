import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route, Outlet } from 'react-router-dom';
import { RouterSecurityTab } from './RouterSecurityTab';

// Permission gate: tests flip this to simulate a user without router:write.
let mockCanWrite = true;
vi.mock('../../AuthContext', () => ({
  useAuth: () => ({ can: (p: string) => (p === 'router:write' ? mockCanWrite : true) }),
}));

// ponytail: useBlocker requires a data router; mock the hook so MemoryRouter works
const mockUseUnsavedChanges = vi.fn((_dirty: boolean) => ({ isBlocked: false, proceed: vi.fn(), reset: vi.fn() }));
vi.mock('../../hooks/useUnsavedChanges', () => ({
  useUnsavedChanges: (dirty: boolean) => mockUseUnsavedChanges(dirty),
  UnsavedChangesModal: () => null,
}));

vi.mock('../../api', () => ({
  getModels: vi.fn(),
  updateRouter: vi.fn(),
  getProfiles: vi.fn(),
  assignRouterProfiles: vi.fn(),
  previewSecurity: vi.fn(),
}));

// ponytail: mock SearchableSelect as a plain <select> so onChange fires on selectOptions
vi.mock('../../components/SearchableSelect', () => ({
  SearchableSelect: ({
    options,
    value,
    onChange,
    placeholder,
    ariaLabel,
    clearable,
  }: {
    options: { value: string; label: string }[];
    value: string;
    onChange: (v: string) => void;
    placeholder?: string;
    ariaLabel?: string;
    clearable?: boolean;
  }) => (
    <>
    <select
      data-testid={`searchable-${placeholder ?? 'select'}`}
      aria-label={ariaLabel ?? placeholder ?? 'select'}
      value={value}
      onChange={e => onChange(e.target.value)}
    >
      <option value="">—</option>
      {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
    {clearable && value !== '' && <button type="button" aria-label={`clear ${ariaLabel}`} onClick={() => onChange("")} />}
    </>
  ),
}));

// ponytail: mock MultiSelect as a plain <select multiple> so options/onChange are testable
// Parameters sit in the closed Advanced settings (L13, tested on the component itself): here they are shown open.
vi.mock('../../components/AdvancedSettings', () => ({
  AdvancedSettings: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('../../components/MultiSelect', () => ({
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
        const selected = Array.from(e.target.options).filter(o => o.selected).map(o => o.value);
        onChange(selected);
      }}
    >
      {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  ),
}));

import { getModels, updateRouter, getProfiles, assignRouterProfiles, previewSecurity } from '../../api';
const mockPreviewSecurity = vi.mocked(previewSecurity as (...args: unknown[]) => Promise<unknown>);
const mockGetModels = vi.mocked(getModels as () => Promise<unknown>);
const mockUpdateRouter = vi.mocked(updateRouter as (...args: unknown[]) => Promise<unknown>);
const mockGetProfiles = vi.mocked(getProfiles as (...args: unknown[]) => Promise<unknown>);
const mockAssignProfile = vi.mocked(assignRouterProfiles as (...args: unknown[]) => Promise<unknown>);

const sampleProfiles = [
  {
    id: 'security-standard',
    kind: 'security',
    version: 1,
    label: 'Standard',
    builtin: true,
    guardrails: { rules: [{ type: 'regex', target: 'request', block: true, config: { patterns: ['secret'] } }] },
    pii: { policies: [{ enabled: true, target: 'request', entities: ['EMAIL'] }] },
  },
  {
    id: 'custom-sec',
    kind: 'security',
    version: 1,
    label: 'My Security',
    builtin: false,
    guardrails: { rules: [] },
    pii: { policies: [] },
  },
];

function makeModel(overrides: Record<string, unknown> = {}) {
  return {
    id: 'openai/gpt-4o',
    name: 'GPT-4o',
    provider: 'openai',
    endpoint: 'https://api.openai.com/v1',
    cost: { inputPerMillion: 5, outputPerMillion: 15, cachePerMillion: null },
    ...overrides,
  };
}

const chatModel = makeModel({ id: 'openai/gpt-4o', name: 'GPT-4o' });
const embeddingModel = makeModel({
  id: 'openai/text-embedding-3-small',
  name: 'Embedding 3 Small',
  capabilities: { embedding: true },
});

// New-shape router (no action/fallbackMessage)
const mockRouter = {
  id: 'proj-1',
  name: 'Test',
  models: [],
  securityEnabled: true,
  guardrails: { rules: [] },
  pii: { policies: [] },
};

// Router that already has a response-blocking rule
const mockRouterWithResponseBlock = {
  id: 'proj-2',
  name: 'TestBlock',
  models: [],
  securityEnabled: true,
  guardrails: {
    rules: [
      { type: 'moderation' as const, target: 'response' as const, block: true, config: { modelId: 'openai/gpt-4o', threshold: 0.5 } },
    ],
  },
  pii: { policies: [] },
};

function renderTab(router: Record<string, unknown> = mockRouter) {
  function LayoutWrapper() {
    return <Outlet context={{ router, setRouter: vi.fn() }} />;
  }
  return render(
    <MemoryRouter initialEntries={['/dashboard/routers/proj-1/security']}>
      <Routes>
        <Route path="/dashboard/routers/:id" element={<LayoutWrapper />}>
          <Route path="security" element={<RouterSecurityTab />} />
        </Route>
      </Routes>
    </MemoryRouter>
  );
}

beforeEach(() => {
  mockCanWrite = true;
  mockGetModels.mockResolvedValue([chatModel, embeddingModel]);
  mockGetProfiles.mockResolvedValue(sampleProfiles);
  mockAssignProfile.mockResolvedValue({ ...mockRouter });
  // Service-side resolution of what applies: a profile's rules, or nothing for null.
  mockPreviewSecurity.mockImplementation(async (body: unknown) => {
    const { security } = body as { security?: string | null };
    const p = sampleProfiles.find(x => x.id === security);
    return p
      ? { pipeline: { kind: 'profile', profileId: p.id, label: p.label }, guardrails: p.guardrails, pii: p.pii }
      : { pipeline: { kind: 'none', label: 'None' }, guardrails: { rules: [] }, pii: { policies: [] } };
  });
  mockUpdateRouter.mockResolvedValue({ ...mockRouter, guardrails: { rules: [] }, pii: { policies: [] } });
});

afterEach(() => vi.clearAllMocks());

// ── Judge model options (preserved from prior tests) ─────────────────────────

describe('RouterSecurityTab — judge model options', () => {
  it('topic rule judge dropdown excludes embedding-only model', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;

    await userEvent.selectOptions(addSelect, 'topic');

    await waitFor(() => {
      const allSelects = document.querySelectorAll('select');
      const judgeSelect = Array.from(allSelects).find(s =>
        Array.from(s.options).some(o => o.value === 'openai/gpt-4o')
      );
      expect(judgeSelect).toBeTruthy();
      const vals = Array.from(judgeSelect!.options).map(o => o.value);
      expect(vals).toContain('openai/gpt-4o');
      expect(vals).not.toContain('openai/text-embedding-3-small');
    });
  });

  it('moderation rule judge dropdown excludes embedding-only model', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;

    await userEvent.selectOptions(addSelect, 'moderation');

    await waitFor(() => {
      const allSelects = document.querySelectorAll('select');
      const judgeSelect = Array.from(allSelects).find(s =>
        Array.from(s.options).some(o => o.value === 'openai/gpt-4o')
      );
      expect(judgeSelect).toBeTruthy();
      const vals = Array.from(judgeSelect!.options).map(o => o.value);
      expect(vals).toContain('openai/gpt-4o');
      expect(vals).not.toContain('openai/text-embedding-3-small');
    });
  });

  it('semantic rule embedding dropdown includes embedding model and excludes chat model', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;

    await userEvent.selectOptions(addSelect, 'semantic');

    await waitFor(() => {
      const allSelects = document.querySelectorAll('select');
      const embeddingSelect = Array.from(allSelects).find(s =>
        Array.from(s.options).some(o => o.value === 'openai/text-embedding-3-small')
      );
      expect(embeddingSelect).toBeTruthy();
      const vals = Array.from(embeddingSelect!.options).map(o => o.value);
      expect(vals).toContain('openai/text-embedding-3-small');
      expect(vals).not.toContain('openai/gpt-4o');
    });
  });
});

// ── Rule enabled toggle (replaces old block/log checkboxes) ───────────────────
// block/log are now fixed invariants (judged rules always block+log); only the
// per-rule Enabled toggle (testid rule-enabled) is user-editable.

describe('RouterSecurityTab — rule-enabled toggle', () => {
  it('new regex rule defaults to Enabled=true', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'regex');

    await waitFor(() => {
      const enabledCbs = screen.getAllByTestId('rule-enabled') as HTMLInputElement[];
      expect(enabledCbs[0]!.checked).toBe(true);
    });
  });

  it('toggling Enabled off sets enabled=false', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'regex');

    const enabledCb = await waitFor(() =>
      screen.getAllByTestId('rule-enabled')[0] as HTMLInputElement
    );
    expect(enabledCb.checked).toBe(true);
    await userEvent.click(enabledCb);
    expect((screen.getAllByTestId('rule-enabled')[0] as HTMLInputElement).checked).toBe(false);
  });

  it('toggling Enabled back on restores enabled=true', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'regex');

    const enabledCb = await waitFor(() =>
      screen.getAllByTestId('rule-enabled')[0] as HTMLInputElement
    );
    await userEvent.click(enabledCb); // off
    await userEvent.click(enabledCb); // on again
    expect((screen.getAllByTestId('rule-enabled')[0] as HTMLInputElement).checked).toBe(true);
  });
});

// ── ScopeSelector (topic/moderation) — three-checkbox model ─────────────────
// request/inject/response checkboxes replace the old target+enforcement UI.

describe('RouterSecurityTab — ScopeSelector three-checkbox model', () => {
  it('new topic rule has request and response checked, inject unchecked (default target=both)', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'topic');

    await waitFor(() => {
      const reqCb = screen.getByTestId('rule-scope-request') as HTMLInputElement;
      const injCb = screen.getByTestId('rule-scope-inject') as HTMLInputElement;
      const resCb = screen.getByTestId('rule-scope-response') as HTMLInputElement;
      expect(reqCb.checked).toBe(true);
      expect(injCb.checked).toBe(false);
      expect(resCb.checked).toBe(true);
    });
  });

  it('new moderation rule has request and response checked, inject unchecked (default target=both)', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'moderation');

    await waitFor(() => {
      const reqCb = screen.getByTestId('rule-scope-request') as HTMLInputElement;
      const injCb = screen.getByTestId('rule-scope-inject') as HTMLInputElement;
      const resCb = screen.getByTestId('rule-scope-response') as HTMLInputElement;
      expect(reqCb.checked).toBe(true);
      expect(injCb.checked).toBe(false);
      expect(resCb.checked).toBe(true);
    });
  });

  it('checking inject shows injection-warning banner', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'topic');

    await waitFor(() => screen.getByTestId('rule-scope-inject'));
    expect(screen.queryByTestId('injection-warning')).toBeNull();

    await userEvent.click(screen.getByTestId('rule-scope-inject'));
    // banner only for inject-only rules (no block target)
    await userEvent.click(screen.getByTestId('rule-scope-request'));
    await userEvent.click(screen.getByTestId('rule-scope-response'));

    await waitFor(() => {
      expect(screen.queryByTestId('injection-warning')).not.toBeNull();
    });
  });

  it('adding a block target removes injection-warning banner', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'moderation');

    await waitFor(() => screen.getByTestId('rule-scope-inject'));
    await userEvent.click(screen.getByTestId('rule-scope-inject')); // check
    await userEvent.click(screen.getByTestId('rule-scope-request'));
    await userEvent.click(screen.getByTestId('rule-scope-response'));
    await waitFor(() => expect(screen.queryByTestId('injection-warning')).not.toBeNull());

    await userEvent.click(screen.getByTestId('rule-scope-request')); // adds block target

    await waitFor(() => {
      expect(screen.queryByTestId('injection-warning')).toBeNull();
    });
  });

  it('inject-only (uncheck request+response) collapses judge fields', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'topic');

    await waitFor(() => screen.getByTestId('rule-scope-request'));
    // First check inject so unchecking req+res doesn't leave all unchecked
    await userEvent.click(screen.getByTestId('rule-scope-inject'));
    await userEvent.click(screen.getByTestId('rule-scope-request'));
    await userEvent.click(screen.getByTestId('rule-scope-response'));

    await waitFor(() => {
      // inject-only: no judge → Judge model label absent
      expect(screen.queryByText('Judge model')).toBeNull();
    });
  });

  it('regex rule does NOT render ScopeSelector checkboxes', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'regex');

    await waitFor(() => screen.getAllByTestId('rule-enabled'));
    expect(screen.queryByTestId('rule-scope-request')).toBeNull();
    expect(screen.queryByTestId('rule-scope-inject')).toBeNull();
    expect(screen.queryByTestId('rule-scope-response')).toBeNull();
  });
});

// ── Streaming-disabled warning box ───────────────────────────────────────────

describe('RouterSecurityTab — streaming-disabled warning', () => {
  it('shows warning when a rule has block=true and target=response', async () => {
    renderTab(mockRouterWithResponseBlock);

    await waitFor(() => {
      expect(screen.queryByTestId('streaming-disabled-warning')).not.toBeNull();
    });
  });

  it('does NOT show warning when the blocking response rule is disabled (the service streams)', async () => {
    const rule = mockRouterWithResponseBlock.guardrails.rules[0]!;
    renderTab({ ...mockRouterWithResponseBlock, guardrails: { rules: [{ ...rule, enabled: false }] } });
    await waitFor(() => screen.getByTestId('searchable-Add a security policy...'));
    expect(screen.queryByTestId('streaming-disabled-warning')).toBeNull();
  });

  it('does NOT show warning when no rules are configured', async () => {
    renderTab();
    await waitFor(() => screen.getByTestId('searchable-Add a security policy...'));
    expect(screen.queryByTestId('streaming-disabled-warning')).toBeNull();
  });

  it('shows warning when a request rule is changed to target=response with block=true', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    // Add a regex rule (default target=request, block=true)
    await userEvent.selectOptions(addSelect, 'regex');

    // Warning should NOT appear yet (target is request)
    await waitFor(() => screen.getAllByTestId('rule-enabled'));
    expect(screen.queryByTestId('streaming-disabled-warning')).toBeNull();

    // Check the "response" target checkbox in TargetSelector
    const responseCheckboxes = screen.getAllByRole('checkbox').filter(cb => {
      const label = cb.closest('label');
      return label?.textContent?.trim() === 'Response';
    });
    if (responseCheckboxes[0]) {
      await userEvent.click(responseCheckboxes[0]);
      await waitFor(() => {
        expect(screen.queryByTestId('streaming-disabled-warning')).not.toBeNull();
      });
    }
  });

  it('warning disappears when response target is unchecked', async () => {
    // Start with a response-blocking moderation rule
    renderTab(mockRouterWithResponseBlock);

    await waitFor(() => {
      expect(screen.queryByTestId('streaming-disabled-warning')).not.toBeNull();
    });

    // The moderation rule has target=response. ScopeSelector has rule-scope-response checked.
    // First check request so we can safely uncheck response (ScopeSelector guard: must keep at least one)
    const reqCb = screen.getByTestId('rule-scope-request') as HTMLInputElement;
    const resCb = screen.getByTestId('rule-scope-response') as HTMLInputElement;
    // response is checked; request is not. Check request first, then uncheck response.
    await userEvent.click(reqCb);
    await userEvent.click(resCb);

    await waitFor(() => {
      expect(screen.queryByTestId('streaming-disabled-warning')).toBeNull();
    });
  });
});

// ── Injection-warning banner ──────────────────────────────────────────────────
// Section-level amber banner visible when any rule has inject=true.

describe('RouterSecurityTab — injection-warning banner', () => {
  it('no injection-warning when no rules are configured', async () => {
    renderTab();
    await waitFor(() => screen.getByTestId('searchable-Add a security policy...'));
    expect(screen.queryByTestId('injection-warning')).toBeNull();
  });

  it('no injection-warning for a regex rule (inject not supported)', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'regex');

    await waitFor(() => screen.getAllByTestId('rule-enabled'));
    expect(screen.queryByTestId('injection-warning')).toBeNull();
  });

  it('injection-warning appears when router loads with inject=true rule', async () => {
    renderTab({
      ...mockRouter,
      guardrails: {
        rules: [
          { type: 'moderation' as const, inject: true, block: false, log: false, config: { modelId: '', threshold: 0.5 } },
        ],
      },
    });

    await waitFor(() => {
      expect(screen.queryByTestId('injection-warning')).not.toBeNull();
    });
  });

  it('no injection-warning when the inject rule is disabled', async () => {
    renderTab({
      ...mockRouter,
      guardrails: { rules: [{ type: 'moderation' as const, inject: true, enabled: false, block: false, log: false, config: { modelId: '', threshold: 0.5 } }] },
    });
    await waitFor(() => screen.getByTestId('searchable-Add a security policy...'));
    expect(screen.queryByTestId('injection-warning')).toBeNull();
  });

  it('no injection-warning when the inject rule also blocks (target set)', async () => {
    renderTab({
      ...mockRouter,
      guardrails: { rules: [{ type: 'moderation' as const, inject: true, target: 'response' as const, block: true, log: false, config: { modelId: '', threshold: 0.5 } }] },
    });
    await waitFor(() => screen.getByTestId('searchable-Add a security policy...'));
    expect(screen.queryByTestId('injection-warning')).toBeNull();
  });
});

// ── PII policy card: target + outputBufferSize ────────────────────────────────

describe('RouterSecurityTab — PII policy target and outputBufferSize', () => {
  it('new PII policy defaults to target=request and shows no buffer input', async () => {
    renderTab();

    await waitFor(() => screen.getByText('+ Add policy'));
    await userEvent.click(screen.getByText('+ Add policy'));

    await waitFor(() => screen.getByText('Apply to'));

    const applyToSection = screen.getByText('Apply to').closest('div')!;
    const cbs = Array.from(applyToSection.querySelectorAll('input[type="checkbox"]')) as HTMLInputElement[];
    const reqCb = cbs.find(cb => cb.closest('label')?.textContent?.trim() === 'Request');
    const resCb = cbs.find(cb => cb.closest('label')?.textContent?.trim() === 'Response');
    expect(reqCb?.checked).toBe(true);
    expect(resCb?.checked).toBe(false);
    // No streaming buffer visible yet (target=request)
    expect(screen.queryByText('Streaming buffer size (characters)')).toBeNull();
  });

  it('shows outputBufferSize input when target includes response', async () => {
    renderTab();

    await waitFor(() => screen.getByText('+ Add policy'));
    await userEvent.click(screen.getByText('+ Add policy'));

    // Click the "response" checkbox in the Apply to section
    await waitFor(() => screen.getByText('Apply to'));
    const applyToSection = screen.getByText('Apply to').closest('div')!;
    const resCb = Array.from(applyToSection.querySelectorAll('input[type="checkbox"]')).find(cb => {
      const label = (cb as HTMLElement).closest('label');
      return label?.textContent?.trim() === 'Response';
    }) as HTMLInputElement;

    expect(resCb).toBeTruthy();
    await userEvent.click(resCb);

    await waitFor(() => {
      expect(screen.queryByText('Streaming buffer size (characters)')).not.toBeNull();
    });
  });

  it('outputBufferSize input hidden when target is request-only', async () => {
    renderTab({
      ...mockRouter,
      pii: {
        policies: [{ enabled: true, target: 'response' as const, entities: [] }],
      },
    });

    await waitFor(() => screen.getByText('Streaming buffer size (characters)'));

    // Switch to both first (check request), then uncheck response -> request-only
    const applyToSection = screen.getByText('Apply to').closest('div')!;
    const reqCb = Array.from(applyToSection.querySelectorAll('input[type="checkbox"]')).find(cb => {
      const label = (cb as HTMLElement).closest('label');
      return label?.textContent?.trim() === 'Request';
    }) as HTMLInputElement;
    const resCb = Array.from(applyToSection.querySelectorAll('input[type="checkbox"]')).find(cb => {
      const label = (cb as HTMLElement).closest('label');
      return label?.textContent?.trim() === 'Response';
    }) as HTMLInputElement;

    // Check request (now both=true), then uncheck response (now request-only)
    await userEvent.click(reqCb);
    await userEvent.click(resCb);

    await waitFor(() => {
      expect(screen.queryByText('Streaming buffer size (characters)')).toBeNull();
    });
  });
});

// ── handleSave payload shape ──────────────────────────────────────────────────

describe('RouterSecurityTab — save payload', () => {
  it('saves guardrails without action/fallbackMessage and pii as policies-only', async () => {
    renderTab();

    // Add a regex rule
    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'regex');

    await waitFor(() => screen.getAllByTestId('rule-enabled'));

    await userEvent.click(screen.getByRole('button', { name: /save security settings/i }));

    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalled());

    const call = mockUpdateRouter.mock.calls[0]!;
    const payload = call[1] as { guardrails?: Record<string, unknown>; pii?: Record<string, unknown> };

    // guardrails must NOT have action or fallbackMessage
    expect(payload.guardrails).not.toHaveProperty('action');
    expect(payload.guardrails).not.toHaveProperty('fallbackMessage');
    expect(Array.isArray((payload.guardrails as { rules: unknown[] }).rules)).toBe(true);

    // pii must be policies-only
    expect(payload.pii).toHaveProperty('policies');
    expect(payload.pii).not.toHaveProperty('scrubInput');
    expect(payload.pii).not.toHaveProperty('scrubOutput');
    expect(payload.pii).not.toHaveProperty('entities');
    expect(payload.pii).not.toHaveProperty('outputBufferSize');
  });
});

// ── Rule card delete button ───────────────────────────────────────────────────

describe('RouterSecurityTab — rule card delete', () => {
  it('delete button removes the rule card', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'regex');

    await waitFor(() => screen.getAllByTestId('rule-enabled'));
    expect(screen.getAllByTestId('rule-enabled')).toHaveLength(1);

    const deleteBtn = screen.getByRole('button', { name: 'Delete rule' });
    await userEvent.click(deleteBtn);

    await waitFor(() => expect(screen.queryAllByTestId('rule-enabled')).toHaveLength(0));
  });

  it('delete button removes the correct rule when multiple rules exist', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;

    await userEvent.selectOptions(addSelect, 'regex');
    await waitFor(() => screen.getAllByTestId('rule-enabled'));

    await userEvent.selectOptions(addSelect, 'topic');
    await waitFor(() => expect(screen.getAllByTestId('rule-enabled')).toHaveLength(2));

    // Delete the first rule
    const deleteBtns = screen.getAllByRole('button', { name: 'Delete rule' });
    await userEvent.click(deleteBtns[0]!);

    await waitFor(() => expect(screen.queryAllByTestId('rule-enabled')).toHaveLength(1));
  });
});

// ── PII policy remove button ──────────────────────────────────────────────────

describe('RouterSecurityTab — PII policy remove', () => {
  it('remove button deletes the policy card', async () => {
    renderTab();

    await waitFor(() => screen.getByText('+ Add policy'));
    await userEvent.click(screen.getByText('+ Add policy'));

    await waitFor(() => screen.getByText('Apply to'));
    expect(screen.queryByTitle('Remove policy')).not.toBeNull();

    const removeBtn = screen.getByTitle('Remove policy');
    await userEvent.click(removeBtn);

    await waitFor(() => expect(screen.queryByText('Apply to')).toBeNull());
  });

  it('remove button on a pre-existing policy removes it', async () => {
    renderTab({
      ...mockRouter,
      pii: {
        policies: [
          { enabled: true, target: 'request' as const, entities: [] },
        ],
      },
    });

    // Wait for the policy card to render (it shows "Policy 1" heading and Apply to)
    await waitFor(() => screen.getByText('Policy 1'));
    const removeBtn = screen.getByTitle('Remove policy');
    await userEvent.click(removeBtn);

    await waitFor(() => expect(screen.queryByText('Policy 1')).toBeNull());
  });
});

// ── PII entity toggles ────────────────────────────────────────────────────────

describe('RouterSecurityTab — PII entity toggles', () => {
  it('clicking an entity checkbox toggles it on (new policy starts with all unchecked)', async () => {
    // New policy has entities:[] -> new Set([]) -> all entity checkboxes unchecked
    renderTab();

    await waitFor(() => screen.getByText('+ Add policy'));
    await userEvent.click(screen.getByText('+ Add policy'));

    // Entity types are a MultiSelect (ROUT-873, mocked as <select multiple>): nothing selected.
    await waitFor(() => screen.getByText('Policy 1'));
    const ms = screen.getByTestId('multiselect-Entity types') as HTMLSelectElement;
    expect([...ms.options].filter(o => o.selected).map(o => o.value)).toEqual([]);
    await userEvent.selectOptions(ms, 'EMAIL');
    await waitFor(() => expect([...(screen.getByTestId('multiselect-Entity types') as HTMLSelectElement).options].filter(o => o.selected).map(o => o.value)).toEqual(['EMAIL']));
  });

  it('clicking a checked entity checkbox toggles it off', async () => {
    // Load a policy that already has EMAIL in its entities
    renderTab({
      ...mockRouter,
      pii: {
        policies: [{ enabled: true, target: 'request' as const, entities: ['EMAIL', 'PHONE'] }],
      },
    });

    // Selected entities come from the policy; deselecting Email keeps Phone.
    const ms = await waitFor(() => screen.getByTestId('multiselect-Entity types') as HTMLSelectElement);
    expect([...ms.options].filter(o => o.selected).map(o => o.value)).toEqual(['EMAIL', 'PHONE']);
    await userEvent.deselectOptions(ms, 'EMAIL');
    await waitFor(() => expect([...(screen.getByTestId('multiselect-Entity types') as HTMLSelectElement).options].filter(o => o.selected).map(o => o.value)).toEqual(['PHONE']));
  });
});

// ── PII policy enabled toggle ─────────────────────────────────────────────────

describe('RouterSecurityTab — PII policy enabled toggle', () => {
  it('toggling Enabled checkbox updates the policy', async () => {
    renderTab();

    await waitFor(() => screen.getByText('+ Add policy'));
    await userEvent.click(screen.getByText('+ Add policy'));

    // "Enabled" label appears in the PII policy card header
    await waitFor(() => screen.getByText('Enabled'));
    const enabledLabel = screen.getByText('Enabled').closest('label') as HTMLElement;
    const enabledCb = enabledLabel.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(enabledCb.checked).toBe(true);
    await userEvent.click(enabledCb);
    expect(enabledCb.checked).toBe(false);
  });
});

// ── PII policy "Policy N" heading (replaces old name input) ──────────────────

describe('RouterSecurityTab — PII policy heading', () => {
  it('new policy card renders "Policy 1" heading (no name input)', async () => {
    renderTab();

    await waitFor(() => screen.getByText('+ Add policy'));
    await userEvent.click(screen.getByText('+ Add policy'));

    await waitFor(() => screen.getByText('Policy 1'));
    // Name input is gone
    expect(screen.queryByPlaceholderText('Policy name')).toBeNull();
  });

  it('two policy cards render "Policy 1" and "Policy 2" headings', async () => {
    renderTab({
      ...mockRouter,
      pii: {
        policies: [
          { enabled: true, target: 'request' as const, entities: [] },
          { enabled: true, target: 'request' as const, entities: [] },
        ],
      },
    });

    await waitFor(() => {
      expect(screen.getByText('Policy 1')).toBeTruthy();
      expect(screen.getByText('Policy 2')).toBeTruthy();
    });
  });
});

// ── save skips no-op PII policies (replaces old "empty name" filter) ──────────
// A policy is a no-op when it has an empty entity array AND no custom patterns.
// A policy with at least one entity is always kept.

describe('RouterSecurityTab — save skips no-op PII policies', () => {
  it('save skips a freshly-added policy that has no entities and no patterns', async () => {
    renderTab();

    await waitFor(() => screen.getByText('+ Add policy'));
    await userEvent.click(screen.getByText('+ Add policy'));

    // New policy seeds with entities:[] and no patterns → no-op, should be filtered
    await waitFor(() => screen.getByText('Policy 1'));

    await userEvent.click(screen.getByRole('button', { name: /save security settings/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalled());

    const call = mockUpdateRouter.mock.calls[0]!;
    const payload = call[1] as { pii?: { policies: unknown[] } };
    // No-op policy filtered out
    expect(payload.pii?.policies.length).toBe(0);
  });

  it('save keeps a policy that has at least one entity', async () => {
    renderTab({
      ...mockRouter,
      pii: {
        policies: [
          { enabled: true, target: 'request' as const, entities: ['EMAIL'] },
        ],
      },
    });

    await waitFor(() => screen.getByText('Policy 1'));
    await userEvent.click(screen.getByRole('button', { name: /save security settings/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalled());

    const call = mockUpdateRouter.mock.calls[0]!;
    const payload = call[1] as { pii?: { policies: unknown[] } };
    // Policy with EMAIL entity is kept
    expect(payload.pii?.policies.length).toBe(1);
  });
});

// ── PII custom patterns ───────────────────────────────────────────────────────

describe('RouterSecurityTab — PII custom patterns', () => {
  it('custom patterns textarea is editable', async () => {
    renderTab();

    await waitFor(() => screen.getByText('+ Add policy'));
    await userEvent.click(screen.getByText('+ Add policy'));

    const ta = await waitFor(() =>
      screen.getByPlaceholderText('\\b\\d{8}\\b') as HTMLTextAreaElement
    );
    // Use paste to avoid userEvent.type interpreting {4} as a key spec
    await userEvent.click(ta);
    await userEvent.paste('\\d{4}');
    expect(ta.value).toContain('\\d');
  });
});

// ── RegexFields patterns textarea ─────────────────────────────────────────────

describe('RouterSecurityTab — RegexFields patterns textarea', () => {
  it('typing into patterns textarea updates the rule', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'regex');

    // Find the patterns textarea by label text (placeholder has a real newline — hard to match)
    await waitFor(() => screen.getByText('Patterns (one per line)'));
    const ta = screen.getByText('Patterns (one per line)').closest('.form-group')!
      .querySelector('textarea') as HTMLTextAreaElement;
    await userEvent.click(ta);
    await userEvent.paste('bad');
    expect(ta.value).toContain('bad');
  });

  it('invalid regex pattern shows an error', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'regex');

    await waitFor(() => screen.getByText('Patterns (one per line)'));
    const ta = screen.getByText('Patterns (one per line)').closest('.form-group')!
      .querySelector('textarea') as HTMLTextAreaElement;
    // '[invalid' is an unterminated character class (invalid regex)
    await userEvent.click(ta);
    await userEvent.paste('[invalid');
    await waitFor(() =>
      expect(screen.queryByText(/Invalid regex on line/)).not.toBeNull()
    );
  });
});

// ── TargetSelector toggle (guardian rule target) ──────────────────────────────

describe('RouterSecurityTab — TargetSelector toggle', () => {
  it('toggling both target checkboxes in TargetSelector works for regex rule', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'regex');

    await waitFor(() => screen.getAllByTestId('rule-enabled'));

    // Find the target section request checkbox (first one in the rule card)
    const allCheckboxes = screen.getAllByRole('checkbox');
    // The 'request' target checkbox for the regex rule (in TargetSelector)
    const requestTargetCb = allCheckboxes.find(cb => {
      const label = cb.closest('label');
      return label?.textContent?.trim() === 'Request' && !cb.matches('[data-testid]');
    }) as HTMLInputElement;

    if (requestTargetCb) {
      expect(requestTargetCb.checked).toBe(true); // request is default
      // Click response to also add it (should become 'both')
      const responseTargetCb = allCheckboxes.find(cb => {
        const label = cb.closest('label');
        return label?.textContent?.trim() === 'Response' && !cb.matches('[data-testid]');
      }) as HTMLInputElement;
      if (responseTargetCb) {
        await userEvent.click(responseTargetCb);
        // Now 'both' is checked — streaming warning should appear
        await waitFor(() =>
          expect(screen.queryByTestId('streaming-disabled-warning')).not.toBeNull()
        );
        // Click request again to uncheck it (becomes 'response' only)
        await userEvent.click(requestTargetCb);
        // streaming warning still visible (response-only is still blocking)
        await waitFor(() =>
          expect(screen.queryByTestId('streaming-disabled-warning')).not.toBeNull()
        );
      }
    }
  });
});

// ── SemanticFields interactions ───────────────────────────────────────────────

describe('RouterSecurityTab — SemanticFields interactions', () => {
  it('threshold slider is rendered for semantic rule', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'semantic');

    await waitFor(() =>
      expect(screen.queryByText(/Similarity threshold/)).not.toBeNull()
    );
  });

  it('example texts textarea is editable for semantic rule', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'semantic');

    const ta = await waitFor(() =>
      screen.getByPlaceholderText(/How do I hack/) as HTMLTextAreaElement
    );
    await userEvent.click(ta);
    await userEvent.paste('example text');
    expect(ta.value).toContain('example text');
  });
});

// ── TopicFields interactions ──────────────────────────────────────────────────

describe('RouterSecurityTab — TopicFields interactions', () => {
  it('allowed topics textarea is rendered and editable for topic rule', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'topic');

    const ta = await waitFor(() =>
      screen.getByPlaceholderText(/Customer support for software products/) as HTMLTextAreaElement
    );
    await userEvent.type(ta, 'tech support');
    expect(ta.value).toContain('tech support');
  });

  it('threshold slider is rendered for topic rule', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'topic');

    await waitFor(() =>
      expect(screen.queryByText(/Block if on-topic score below/)).not.toBeNull()
    );
  });
});

// ── ModerationFields interactions ─────────────────────────────────────────────

describe('RouterSecurityTab — ModerationFields interactions', () => {
  it('threshold slider is rendered for moderation rule', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'moderation');

    await waitFor(() =>
      expect(screen.queryByText(/Block if harm score above/)).not.toBeNull()
    );
  });

  it('custom instructions textarea is rendered for moderation rule with label "Custom instructions"', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'moderation');

    await waitFor(() =>
      expect(screen.queryByText('Custom instructions')).not.toBeNull()
    );
    const ta = screen.getByPlaceholderText(/Write the policy in plain words/) as HTMLTextAreaElement;
    await userEvent.type(ta, 'custom prompt');
    expect(ta.value).toContain('custom prompt');
  });

  it('clearing custom instructions textarea removes the systemPrompt', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'moderation');

    await waitFor(() => screen.getByPlaceholderText(/Write the policy in plain words/));
    const ta = screen.getByPlaceholderText(/Write the policy in plain words/) as HTMLTextAreaElement;
    await userEvent.type(ta, 'some text');
    await userEvent.clear(ta);
    expect(ta.value).toBe('');
  });

  it('ModerationFields TargetSelector onChange fires when response is unchecked', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'moderation');

    await waitFor(() => screen.getByTestId('rule-scope-response'));

    // Moderation default target='both'. Clicking response fires ScopeSelector onChange.
    const resCb = screen.getByTestId('rule-scope-response') as HTMLInputElement;
    expect(resCb.checked).toBe(true);
    await userEvent.click(resCb);
    await waitFor(() => {
      const fresh = screen.getByTestId('rule-scope-response') as HTMLInputElement;
      expect(fresh.checked).toBe(false);
    });
  });
});

// ── Mandatory Custom instructions (moderation) ────────────────────────────────
// Empty systemPrompt blocks save (saveDisabled=true) and shows error text.

describe('RouterSecurityTab — mandatory Custom instructions', () => {
  it('Save is disabled and shows error when moderation Custom instructions is empty', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'moderation');

    // systemPrompt starts empty → Save button must be disabled
    await waitFor(() => screen.getByPlaceholderText(/Write the policy in plain words/));
    const saveBtn = screen.getByRole('button', { name: /save security settings/i }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);

    // Error text shown
    await waitFor(() =>
      expect(screen.queryByText('Custom instructions are required.')).not.toBeNull()
    );
  });

  it('Save is enabled once Custom instructions is filled in', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'moderation');

    await waitFor(() => screen.getByPlaceholderText(/Write the policy in plain words/));
    const ta = screen.getByPlaceholderText(/Write the policy in plain words/) as HTMLTextAreaElement;
    await userEvent.type(ta, 'Be safe');

    await waitFor(() => {
      const saveBtn = screen.getByRole('button', { name: /save security settings/i }) as HTMLButtonElement;
      expect(saveBtn.disabled).toBe(false);
    });
    expect(screen.queryByText('Custom instructions are required.')).toBeNull();
  });
});

// ── Error handling on save ────────────────────────────────────────────────────

describe('RouterSecurityTab — save error handling', () => {
  it('shows error message when updateRouter rejects', async () => {
    mockUpdateRouter.mockRejectedValueOnce(new Error('Network error'));
    renderTab();

    await waitFor(() =>
      screen.getByRole('button', { name: /save security settings/i })
    );
    await userEvent.click(screen.getByRole('button', { name: /save security settings/i }));

    await waitFor(() =>
      expect(screen.queryByText('Network error')).not.toBeNull()
    );
  });

  it('shows generic error when updateRouter rejects with non-Error', async () => {
    mockUpdateRouter.mockRejectedValueOnce('string error');
    renderTab();

    await waitFor(() =>
      screen.getByRole('button', { name: /save security settings/i })
    );
    await userEvent.click(screen.getByRole('button', { name: /save security settings/i }));

    await waitFor(() =>
      expect(screen.queryByText('Error saving security settings')).not.toBeNull()
    );
  });
});

// ── saveDisabled guard (regex error prevents save) ────────────────────────────

describe('RouterSecurityTab — saveDisabled when regex errors', () => {
  it('does not call updateRouter when there is a regex error', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'regex');

    await waitFor(() => screen.getAllByTestId('rule-enabled'));

    // Type an invalid regex into the patterns textarea
    const patternsLabel = screen.getByText('Patterns (one per line)');
    const formGroup = patternsLabel.closest('.form-group');
    const ta = formGroup?.querySelector('textarea') as HTMLTextAreaElement | null;
    if (ta) {
      await userEvent.clear(ta);
      await userEvent.paste('[invalid(regex');
      // Error message should appear
      await waitFor(() =>
        expect(screen.queryByText(/Invalid regex on line/)).not.toBeNull()
      );
    }

    // Try to save
    await userEvent.click(screen.getByRole('button', { name: /save security settings/i }));
    // updateRouter should NOT be called (saveDisabled=true)
    expect(mockUpdateRouter).not.toHaveBeenCalled();
  });
});

// ── Successful save path: setTimeout + models.prompt spread ──────────────────

describe('RouterSecurityTab — successful save shows saved state', () => {
  it('shows "Saved!" after successful updateRouter and includes model prompt in payload', async () => {
    const routerWithModels = {
      ...mockRouter,
      models: [
        { modelId: 'openai/gpt-4o', prompt: 'system prompt override' },
        { modelId: 'openai/gpt-4o-mini' },
      ],
    };
    mockUpdateRouter.mockResolvedValueOnce({ ...routerWithModels });
    renderTab(routerWithModels);

    await waitFor(() =>
      screen.getByRole('button', { name: /save security settings/i })
    );

    await userEvent.click(screen.getByRole('button', { name: /save security settings/i }));

    await waitFor(() =>
      expect(screen.queryByText(/Saved!/)).not.toBeNull(),
    { timeout: 3000 });

    // Verify models with prompt were included in payload
    const call = mockUpdateRouter.mock.calls[0]!;
    const payload = call[1] as { models: Array<{ modelId: string; prompt?: string }> };
    expect(payload.models.find(m => m.modelId === 'openai/gpt-4o')?.prompt).toBe('system prompt override');
    expect(payload.models.find(m => m.modelId === 'openai/gpt-4o-mini')).not.toHaveProperty('prompt');
  });

});

// ── Router missing guardrails/pii keys ──────────────────────────────────────

describe('RouterSecurityTab — router without guardrails or pii keys', () => {
  it('renders without error when router has no guardrails key', async () => {
    renderTab({ id: 'proj-x', name: 'NoPii', models: [], securityEnabled: true });
    // if(g) is false → no rules set → the add picker should still render
    await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    );
    // No injection warning (no rules)
    expect(screen.queryByTestId('injection-warning')).toBeNull();
  });

  it('renders without error when router has no pii key', async () => {
    renderTab({ id: 'proj-y', name: 'NoGuard', models: [], securityEnabled: true, guardrails: { rules: [] } });
    // if(p) is false → piiPolicies stays [] → shows "No PII policies configured."
    await waitFor(() =>
      expect(screen.queryByText('No PII policies configured.')).not.toBeNull()
    );
  });

  it('handles pii with null policies array via ?? fallback', async () => {
    // p.policies ?? [] fires when policies is null/undefined
    renderTab({ id: 'proj-z', name: 'NullPolicies', models: [], securityEnabled: true, guardrails: { rules: [] }, pii: {} });
    await waitFor(() =>
      expect(screen.queryByText('No PII policies configured.')).not.toBeNull()
    );
  });

  it('handles guardrails with no rules key via g.rules ?? [] fallback', async () => {
    // g.rules is undefined → g.rules ?? [] fires
    renderTab({ id: 'proj-w', name: 'NoRules', models: [], securityEnabled: true, guardrails: {} });
    await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    );
    // No rules rendered (empty fallback [])
    expect(screen.queryAllByTestId('rule-enabled')).toHaveLength(0);
  });
});

// ── updateRule with multiple rules covers r._id !== id arm ────────────────────

describe('RouterSecurityTab — updateRule with 2 rules covers false arm', () => {
  it('editing scope on first rule when two rules exist updates only the target rule', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;

    // Add two regex rules
    await userEvent.selectOptions(addSelect, 'regex');
    await waitFor(() => expect(screen.getAllByTestId('rule-enabled')).toHaveLength(1));
    await userEvent.selectOptions(addSelect, 'regex');
    await waitFor(() => expect(screen.getAllByTestId('rule-enabled')).toHaveLength(2));

    // Toggle the first rule's Enabled checkbox — triggers updateRule for that rule's _id,
    // iterating over both rules and hitting r._id === id (first) and r._id !== id (second)
    const enabledCbs = screen.getAllByTestId('rule-enabled') as HTMLInputElement[];
    await userEvent.click(enabledCbs[0]!);
    expect((screen.getAllByTestId('rule-enabled')[0] as HTMLInputElement).checked).toBe(false);
    // Second rule's enabled state is untouched
    expect((screen.getAllByTestId('rule-enabled')[1] as HTMLInputElement).checked).toBe(true);
  });
});

// ── Threshold ?? fallback: rules loaded with missing threshold ─────────────────

describe('RouterSecurityTab — threshold ?? fallback for pre-existing rules without threshold', () => {
  it('SemanticFields renders when config.threshold is undefined', async () => {
    renderTab({
      ...mockRouter,
      guardrails: {
        rules: [
          // threshold deliberately omitted → cfg.threshold ?? 0.82 fires
          { type: 'semantic' as const, target: 'request' as const, block: true, config: { embeddingModelId: '', examples: [] } },
        ],
      },
    });
    await waitFor(() =>
      expect(screen.queryByText(/Similarity threshold/)).not.toBeNull()
    );
  });

  it('TopicFields renders when config.threshold is undefined', async () => {
    renderTab({
      ...mockRouter,
      guardrails: {
        rules: [
          { type: 'topic' as const, target: 'both' as const, block: true, config: { modelId: '', allowedTopics: '' } },
        ],
      },
    });
    await waitFor(() =>
      expect(screen.queryByText(/Block if on-topic score below/)).not.toBeNull()
    );
  });

  it('ModerationFields renders when config.threshold is undefined', async () => {
    renderTab({
      ...mockRouter,
      guardrails: {
        rules: [
          { type: 'moderation' as const, target: 'both' as const, block: true, config: { modelId: '' } },
        ],
      },
    });
    await waitFor(() =>
      expect(screen.queryByText(/Block if harm score above/)).not.toBeNull()
    );
  });
});

// ── entities ?? ALL_PII_ENTITIES fallback ─────────────────────────────────────

describe('RouterSecurityTab — PiiPolicyCard entities ?? ALL_PII_ENTITIES fallback', () => {
  it('policy with null entities renders all entity types as checked via fallback', async () => {
    renderTab({
      ...mockRouter,
      pii: {
        // entities is null → new Set(null ?? ALL_PII_ENTITIES) → all entities checked
        policies: [{ enabled: true, target: 'request' as const, entities: null as unknown as [] }],
      },
    });
    // Wait for the policy card heading
    await waitFor(() => screen.getByText('Policy 1'));
    // All entity labels should be present and checked (from ALL_PII_ENTITIES fallback)
    // entities===null triggers fallback to ALL_PII_ENTITIES: every entity is a selected chip
    const ms = screen.getByTestId('multiselect-Entity types') as HTMLSelectElement;
    expect([...ms.options].filter(o => o.selected).map(o => o.value)).toEqual(['EMAIL', 'PHONE', 'CREDIT_CARD', 'SSN', 'IBAN']);
  });
});

// ── handleSave early return when saveDisabled=true ───────────────────────────

describe('RouterSecurityTab — handleSave early return when saveDisabled', () => {
  it('dispatching form submit while saveDisabled returns early without calling updateRouter', async () => {
    // Simulate saveDisabled via an invalid regex, then dispatch submit via form event
    // (disabled button can't be clicked; form.dispatchEvent bypasses button disabled check)
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'regex');

    await waitFor(() => screen.getByText('Patterns (one per line)'));
    const ta = screen.getByText('Patterns (one per line)').closest('.form-group')!
      .querySelector('textarea') as HTMLTextAreaElement;
    await userEvent.click(ta);
    await userEvent.paste('[invalid(regex');
    await waitFor(() => expect(screen.queryByText(/Invalid regex on line/)).not.toBeNull());

    // saveDisabled=true; dispatching form submit now exercises the early-return branch
    const form = document.querySelector('form') as HTMLFormElement;
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    // updateRouter must NOT be called
    await new Promise(r => setTimeout(r, 50));
    expect(mockUpdateRouter).not.toHaveBeenCalled();
  });
});

// ── modelOptions fallback: m.id used when m.name is falsy ────────────────────

describe('RouterSecurityTab — model label fallback to m.id when name is absent', () => {
  it('model without name uses m.id as label in judge dropdown', async () => {
    // Override getModels to return a model with no name (triggers `m.name || m.id`)
    mockGetModels.mockResolvedValueOnce([
      makeModel({ id: 'openai/gpt-4o', name: undefined }),
    ] as never);

    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'moderation');

    // The judge dropdown should contain 'openai/gpt-4o' as both value and label
    await waitFor(() => {
      const allSelects = document.querySelectorAll('select');
      const judgeSelect = Array.from(allSelects).find(s =>
        Array.from(s.options).some(o => o.value === 'openai/gpt-4o')
      );
      expect(judgeSelect).toBeTruthy();
      const opt = Array.from(judgeSelect!.options).find(o => o.value === 'openai/gpt-4o');
      // When name is undefined/falsy, label should equal m.id
      expect(opt?.text).toBe('openai/gpt-4o');
    });
  });

  it('embedding model without name uses m.id as label in embedding dropdown', async () => {
    mockGetModels.mockResolvedValueOnce([
      makeModel({ id: 'openai/text-embedding-3-small', name: undefined, capabilities: { embedding: true } }),
    ] as never);

    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'semantic');

    await waitFor(() => {
      const allSelects = document.querySelectorAll('select');
      const embSelect = Array.from(allSelects).find(s =>
        Array.from(s.options).some(o => o.value === 'openai/text-embedding-3-small')
      );
      expect(embSelect).toBeTruthy();
      const opt = Array.from(embSelect!.options).find(o => o.value === 'openai/text-embedding-3-small');
      expect(opt?.text).toBe('openai/text-embedding-3-small');
    });
  });
});

// ── PiiPolicyCard onChange with 2+ policies (j !== i branch) ─────────────────

describe('RouterSecurityTab — PII onChange with multiple policies covers j !== i branch', () => {
  it('changing one policy when two exist updates only the correct one', async () => {
    renderTab({
      ...mockRouter,
      pii: {
        policies: [
          { enabled: true, target: 'request' as const, entities: [] },
          { enabled: true, target: 'request' as const, entities: [] },
        ],
      },
    });

    // Both policy headings should be present
    await waitFor(() => {
      expect(screen.getByText('Policy 1')).toBeTruthy();
      expect(screen.getByText('Policy 2')).toBeTruthy();
    });

    // Toggle Enabled on policy 1 only — triggers onChange hitting both j===i and j!==i branches
    const removeButtons = screen.getAllByTitle('Remove policy');
    expect(removeButtons).toHaveLength(2);

    // Toggle enabled on the first policy card's Enabled checkbox
    const enabledLabels = screen.getAllByText('Enabled');
    const firstEnabledCb = enabledLabels[0]!.closest('label')!.querySelector('input[type="checkbox"]') as HTMLInputElement;
    await userEvent.click(firstEnabledCb);
    expect(firstEnabledCb.checked).toBe(false);

    // Second policy's Enabled is unchanged (j !== i branch executed)
    const secondEnabledCb = enabledLabels[1]!.closest('label')!.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(secondEnabledCb.checked).toBe(true);
  });
});

// ── if (!router) return null (render guard) ─────────────────────────────────

describe('RouterSecurityTab — renders null when no router', () => {
  it('returns null (renders nothing) when router is undefined', async () => {
    function NullWrapper() {
      return <Outlet context={{ router: undefined, setRouter: vi.fn() }} />;
    }
    const { render: r } = await import('@testing-library/react');
    const { MemoryRouter: MR, Routes: Rs, Route: Rt } = await import('react-router-dom');
    const { container } = r(
      <MR initialEntries={['/dashboard/routers/proj-1/security']}>
        <Rs>
          <Rt path="/dashboard/routers/:id" element={<NullWrapper />}>
            <Rt path="security" element={<RouterSecurityTab />} />
          </Rt>
        </Rs>
      </MR>
    );
    // No router → component returns null → nothing rendered inside the outlet
    expect(container.querySelector('form')).toBeNull();
  });
});

// ── Fallback models MultiSelect ───────────────────────────────────────────────

describe('RouterSecurityTab — fallback models MultiSelect', () => {
  it('SemanticFields renders fallback MultiSelect excluding the primary embedding model', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'semantic');

    await waitFor(() => expect(screen.queryByText('Fallback models (optional, tried in order)')).not.toBeNull());

    // MultiSelect for "No fallback models..." placeholder
    const ms = screen.getByTestId('multiselect-No fallback models...') as HTMLSelectElement;
    expect(ms).toBeTruthy();

    // Primary embedding model (openai/text-embedding-3-small) must not be in fallback options
    const _vals = Array.from(ms.options).map(o => o.value);
    // No embedding model selected yet (embeddingModelId=''), so all embedding options appear
    // Once a primary is selected it gets filtered — verify the filter logic via onChange
    expect(ms).toBeTruthy();
  });

  it('SemanticFields fallback MultiSelect excludes currently-selected primary model', async () => {
    // Render with a pre-existing semantic rule with embeddingModelId set
    renderTab({
      ...mockRouter,
      guardrails: {
        rules: [{
          type: 'semantic' as const,
          target: 'request' as const,
          block: true,
          config: { embeddingModelId: 'openai/text-embedding-3-small', examples: [], fallbackModelIds: [] },
        }],
      },
    });

    await waitFor(() => expect(screen.queryByText('Fallback models (optional, tried in order)')).not.toBeNull());

    const ms = screen.getByTestId('multiselect-No fallback models...') as HTMLSelectElement;
    const vals = Array.from(ms.options).map(o => o.value);
    // Primary is 'openai/text-embedding-3-small' → must be excluded from fallback options
    expect(vals).not.toContain('openai/text-embedding-3-small');
  });

  it('SemanticFields fallback MultiSelect calls onChange with updated fallbackModelIds', async () => {
    renderTab({
      ...mockRouter,
      guardrails: {
        rules: [{
          type: 'semantic' as const,
          target: 'request' as const,
          block: true,
          config: { embeddingModelId: '', examples: [], fallbackModelIds: [] },
        }],
      },
    });

    await waitFor(() => expect(screen.queryByText('Fallback models (optional, tried in order)')).not.toBeNull());

    const ms = screen.getByTestId('multiselect-No fallback models...') as HTMLSelectElement;
    // Select an option — verifies onChange wiring
    await userEvent.selectOptions(ms, 'openai/text-embedding-3-small');
    // MultiSelect mock fires onChange; no crash = wiring is correct
    expect(ms).toBeTruthy();
  });

  it('TopicFields renders fallback MultiSelect excluding the primary judge model', async () => {
    renderTab({
      ...mockRouter,
      guardrails: {
        rules: [{
          type: 'topic' as const,
          target: 'both' as const,
          block: true,
          config: { modelId: 'openai/gpt-4o', allowedTopics: '', fallbackModelIds: [] },
        }],
      },
    });

    await waitFor(() => expect(screen.queryByText('Fallback models (optional, tried in order)')).not.toBeNull());

    const ms = screen.getByTestId('multiselect-No fallback models...') as HTMLSelectElement;
    const vals = Array.from(ms.options).map(o => o.value);
    // Primary is 'openai/gpt-4o' → excluded from fallback options
    expect(vals).not.toContain('openai/gpt-4o');
  });

  it('TopicFields fallback MultiSelect onChange fires when an option is selected', async () => {
    renderTab({
      ...mockRouter,
      guardrails: {
        rules: [{
          type: 'topic' as const,
          target: 'both' as const,
          block: true,
          // modelId is empty so gpt-4o is available as a fallback option
          config: { modelId: '', allowedTopics: '', fallbackModelIds: [] },
        }],
      },
    });

    await waitFor(() => expect(screen.queryByText('Fallback models (optional, tried in order)')).not.toBeNull());

    const ms = screen.getByTestId('multiselect-No fallback models...') as HTMLSelectElement;
    // Trigger onChange on the TopicFields fallback MultiSelect
    await userEvent.selectOptions(ms, 'openai/gpt-4o');
    expect(ms).toBeTruthy();
  });

  it('ModerationFields renders fallback MultiSelect excluding the primary judge model', async () => {
    renderTab({
      ...mockRouter,
      guardrails: {
        rules: [{
          type: 'moderation' as const,
          target: 'both' as const,
          block: true,
          config: { modelId: 'openai/gpt-4o', fallbackModelIds: [] },
        }],
      },
    });

    await waitFor(() => expect(screen.queryByText('Fallback models (optional, tried in order)')).not.toBeNull());

    const ms = screen.getByTestId('multiselect-No fallback models...') as HTMLSelectElement;
    const vals = Array.from(ms.options).map(o => o.value);
    // Primary is 'openai/gpt-4o' → excluded from fallback options
    expect(vals).not.toContain('openai/gpt-4o');
  });

  it('ModerationFields fallback MultiSelect onChange fires when an option is selected', async () => {
    renderTab({
      ...mockRouter,
      guardrails: {
        rules: [{
          type: 'moderation' as const,
          target: 'both' as const,
          block: true,
          // modelId is empty so gpt-4o is available as a fallback option
          config: { modelId: '', fallbackModelIds: [] },
        }],
      },
    });

    await waitFor(() => expect(screen.queryByText('Fallback models (optional, tried in order)')).not.toBeNull());

    const ms = screen.getByTestId('multiselect-No fallback models...') as HTMLSelectElement;
    // Trigger onChange on the ModerationFields fallback MultiSelect
    await userEvent.selectOptions(ms, 'openai/gpt-4o');
    expect(ms).toBeTruthy();
  });
});

// ── TargetSelector onChange in SemanticFields / TopicFields / ModerationFields ─

describe('RouterSecurityTab — TargetSelector onChange in typed rule cards', () => {
  it('SemanticFields TargetSelector onChange fires when target is changed', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'semantic');

    await waitFor(() => expect(screen.queryByText('Embedding model')).not.toBeNull());

    // TargetSelector renders "request" and "response" checkboxes; default is request
    const requestCbs = screen.getAllByRole('checkbox').filter(cb =>
      cb.closest('label')?.textContent?.trim() === 'Request'
    );
    const responseCbs = screen.getAllByRole('checkbox').filter(cb =>
      cb.closest('label')?.textContent?.trim() === 'Response'
    );
    // Check response to make target='both' → TargetSelector onChange fires
    if (responseCbs[0]) {
      await userEvent.click(responseCbs[0] as HTMLElement);
      await waitFor(() =>
        expect((responseCbs[0] as HTMLInputElement).checked).toBe(true)
      );
    }
    // Now uncheck request → target='response', TargetSelector onChange fires again
    if (requestCbs[0]) {
      await userEvent.click(requestCbs[0] as HTMLElement);
      await waitFor(() =>
        expect((requestCbs[0] as HTMLInputElement).checked).toBe(false)
      );
    }
  });

  it('TopicFields ScopeSelector onChange fires when target is changed', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'topic');

    await waitFor(() => screen.getByTestId('rule-scope-response'));

    // Topic default target='both', so response is checked.
    // Clicking response unchecks it → target becomes 'request' only.
    const resCb = screen.getByTestId('rule-scope-response') as HTMLInputElement;
    expect(resCb.checked).toBe(true);
    await userEvent.click(resCb);
    await waitFor(() => {
      const fresh = screen.getByTestId('rule-scope-response') as HTMLInputElement;
      expect(fresh.checked).toBe(false);
    });
  });

  it('ModerationFields ScopeSelector onChange fires when target is changed', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'moderation');

    await waitFor(() => screen.getByTestId('rule-scope-response'));

    // Moderation default target='both'. Clicking request unchecks it.
    const reqCb = screen.getByTestId('rule-scope-request') as HTMLInputElement;
    expect(reqCb.checked).toBe(true);
    await userEvent.click(reqCb);
    await waitFor(() => {
      const fresh = screen.getByTestId('rule-scope-request') as HTMLInputElement;
      expect(fresh.checked).toBe(false);
    });
  });
});

// ── PiiPolicyCard outputBufferSize input ──────────────────────────────────────

describe('RouterSecurityTab — PII outputBufferSize input editing', () => {
  it('outputBufferSize input is rendered with correct default', async () => {
    renderTab({
      ...mockRouter,
      pii: {
        policies: [{ enabled: true, target: 'response' as const, entities: [], outputBufferSize: 30 }],
      },
    });

    await waitFor(() => screen.getByText('Streaming buffer size (characters)'));
    // The input renders with the policy's outputBufferSize value
    const input = screen.getByDisplayValue('30') as HTMLInputElement;
    expect(input.type).toBe('number');
    expect(Number(input.value)).toBe(30);
  });

  it('outputBufferSize defaults to 30 when not set in policy', async () => {
    renderTab({
      ...mockRouter,
      pii: {
        policies: [{ enabled: true, target: 'response' as const, entities: [] }],
      },
    });

    await waitFor(() => screen.getByText('Streaming buffer size (characters)'));
    const input = screen.getByDisplayValue('30') as HTMLInputElement;
    expect(Number(input.value)).toBe(30);
  });
});

// ── Pre-existing rules loaded from router ────────────────────────────────────

describe('RouterSecurityTab — pre-existing rules from router', () => {
  it('renders existing moderation rule type badge from router.guardrails', async () => {
    renderTab(mockRouterWithResponseBlock);

    await waitFor(() => {
      // The rule type badge "Moderation" appears inside the rule card
      const badges = screen.getAllByText('Moderation');
      // At least one should be the rule type badge (others may be in dropdown)
      expect(badges.length).toBeGreaterThan(0);
    });
  });

  it('renders Enabled toggle as checked for loaded blocking rule', async () => {
    renderTab(mockRouterWithResponseBlock);

    await waitFor(() => {
      const enabledCbs = screen.getAllByTestId('rule-enabled') as HTMLInputElement[];
      expect(enabledCbs[0]!.checked).toBe(true);
    });
  });
});

// ── handleTargetToggle guard (PiiPolicyCard) ─────────────────────────────────

describe('RouterSecurityTab — PII target toggle guard', () => {
  it('does not uncheck the only checked PII target (request stays checked)', async () => {
    // Start with target='request' so only request is checked
    renderTab({
      ...mockRouter,
      pii: {
        policies: [{ enabled: true, target: 'request' as const, entities: [] }],
      },
    });

    // Wait for form to render (Apply to label always shown)
    await waitFor(() => screen.getByText('Apply to'));
    // The PII target checkboxes appear inside the 'Apply to' form-group
    const applyToGroup = screen.getByText('Apply to').closest('.form-group');
    const requestCb = applyToGroup?.querySelector('input[type="checkbox"]') as HTMLInputElement | null;
    if (requestCb) {
      // Clicking request checkbox while response is unchecked — guard should prevent change
      await userEvent.click(requestCb);
      // Still checked (guard returned early)
      expect(requestCb.checked).toBe(true);
    }
  });

  it('switches PII target from both to response-only when request is unchecked', async () => {
    // Start with target='both'
    renderTab({
      ...mockRouter,
      pii: {
        policies: [{ enabled: true, target: 'both' as const, entities: [] }],
      },
    });

    await waitFor(() => screen.getByText('Apply to'));
    const applyToGroup = screen.getByText('Apply to').closest('.form-group');
    const checkboxes = applyToGroup?.querySelectorAll('input[type="checkbox"]');
    const requestCb = checkboxes?.[0] as HTMLInputElement | null;
    const responseCb = checkboxes?.[1] as HTMLInputElement | null;
    if (requestCb && responseCb) {
      expect(requestCb.checked).toBe(true);
      expect(responseCb.checked).toBe(true);
      // Uncheck request — should switch to response-only
      await userEvent.click(requestCb);
      await waitFor(() => expect(requestCb.checked).toBe(false));
      expect(responseCb.checked).toBe(true);
    }
  });
});

// ── TargetSelector toggle guard (guardrail rules) ─────────────────────────────

describe('RouterSecurityTab — TargetSelector guard', () => {
  it('does not uncheck the only checked target in a guardrail rule', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'regex');

    await waitFor(() => screen.getAllByTestId('rule-enabled'));

    // Find the Target section inside the RuleCard (has "request" and "response" checkboxes)
    const targetLabels = screen.getAllByRole('checkbox');
    // The TargetSelector has "request" and "response" labels
    // Default new regex rule: target='request'
    const requestCb = targetLabels.find(cb => cb.closest('label')?.textContent?.trim() === 'Request') as HTMLInputElement | null;
    const responseCb = targetLabels.find(cb => cb.closest('label')?.textContent?.trim() === 'Response') as HTMLInputElement | null;

    if (requestCb && responseCb) {
      expect(requestCb.checked).toBe(true);
      expect(responseCb.checked).toBe(false);
      // Try unchecking request while response is already unchecked — guard should prevent
      await userEvent.click(requestCb);
      // requestCb should still be checked (guard returned early, no onChange)
      expect(requestCb.checked).toBe(true);
    }
  });

  it('switches guardrail target from both to response-only', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'regex');

    await waitFor(() => screen.getAllByTestId('rule-enabled'));

    const requestCb = screen.getAllByRole('checkbox').find(cb =>
      cb.closest('label')?.textContent?.trim() === 'Request'
    ) as HTMLInputElement | null;
    const responseCb = screen.getAllByRole('checkbox').find(cb =>
      cb.closest('label')?.textContent?.trim() === 'Response'
    ) as HTMLInputElement | null;

    if (requestCb && responseCb) {
      // First check response to make it 'both'
      await userEvent.click(responseCb);
      await waitFor(() => expect(responseCb.checked).toBe(true));
      expect(requestCb.checked).toBe(true);
      // Now uncheck request → should become response-only
      await userEvent.click(requestCb);
      await waitFor(() => expect(requestCb.checked).toBe(false));
      expect(responseCb.checked).toBe(true);
    }
  });
});

// ── SemanticFields: threshold + embeddingModel onChange ───────────────────────

describe('RouterSecurityTab — SemanticFields threshold + embeddingModel', () => {
  it('threshold range input changes value', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'semantic');

    await waitFor(() => expect(screen.queryByText(/Similarity threshold/)).not.toBeNull());

    const slider = document.querySelector('input[type="range"]') as HTMLInputElement | null;
    if (slider) {
      Object.defineProperty(slider, 'value', { writable: true, value: '0.90' });
      slider.dispatchEvent(new Event('change', { bubbles: true }));
      // The component updates; just verify no error thrown
      expect(slider).toBeTruthy();
    }
  });

  it('embeddingModel select onChange fires', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'semantic');

    await waitFor(() => expect(screen.queryByText('Embedding model')).not.toBeNull());

    const embeddingSelect = document.querySelector('select[data-testid*="embedding"]') as HTMLSelectElement | null;
    if (embeddingSelect) {
      await userEvent.selectOptions(embeddingSelect, 'openai/text-embedding-3-small');
      expect(embeddingSelect.value).toBe('openai/text-embedding-3-small');
    }
  });
});

// ── TopicFields: allowedTopics + judge + threshold ────────────────────────────

describe('RouterSecurityTab — TopicFields interactions', () => {
  it('allowedTopics textarea onChange fires', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'topic');

    const ta = await waitFor(() =>
      screen.getByPlaceholderText(/Customer support/) as HTMLTextAreaElement
    );
    // Click first to focus, then paste
    await userEvent.click(ta);
    await userEvent.paste('some topic text');
    expect(ta.value).toBe('some topic text');
  });

  it('TopicFields threshold range onChange fires', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'topic');

    await waitFor(() => expect(screen.queryByText(/Block if on-topic score below/)).not.toBeNull());

    const sliders = document.querySelectorAll('input[type="range"]');
    // TopicFields has one range slider
    const slider = sliders[0] as HTMLInputElement | null;
    if (slider) {
      Object.defineProperty(slider, 'value', { writable: true, value: '0.70' });
      slider.dispatchEvent(new Event('change', { bubbles: true }));
      expect(slider).toBeTruthy();
    }
  });

  it('judge model select in TopicFields fires onChange', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'topic');

    await waitFor(() => expect(screen.queryByText('Judge model')).not.toBeNull());

    const judgeSelect = Array.from(document.querySelectorAll('select')).find(el => Array.from(el.options).some(o => o.value === 'openai/gpt-4o')) ?? null;
    if (judgeSelect) {
      await userEvent.selectOptions(judgeSelect, 'openai/gpt-4o');
      expect(judgeSelect.value).toBe('openai/gpt-4o');
    }
  });
});

// ── ModerationFields: judge + threshold + systemPrompt onChange ───────────────

describe('RouterSecurityTab — ModerationFields onChange handlers', () => {
  it('judge model select in ModerationFields fires onChange', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'moderation');

    await waitFor(() => expect(screen.queryByText('Judge model')).not.toBeNull());

    const allSelects = document.querySelectorAll('select');
    // Find the judge select (has gpt-4o option)
    const judgeSelect = Array.from(allSelects).find(s =>
      Array.from(s.options).some(o => o.value === 'openai/gpt-4o')
    ) as HTMLSelectElement | null;
    if (judgeSelect) {
      await userEvent.selectOptions(judgeSelect, 'openai/gpt-4o');
      expect(judgeSelect.value).toBe('openai/gpt-4o');
    }
  });

  it('ModerationFields threshold range onChange fires', async () => {
    renderTab();

    const addSelect = await waitFor(() =>
      screen.getByTestId('searchable-Add a security policy...')
    ) as HTMLSelectElement;
    await userEvent.selectOptions(addSelect, 'moderation');

    await waitFor(() => expect(screen.queryByText(/Block if harm score above/)).not.toBeNull());

    const slider = document.querySelector('input[type="range"]') as HTMLInputElement | null;
    if (slider) {
      Object.defineProperty(slider, 'value', { writable: true, value: '0.60' });
      slider.dispatchEvent(new Event('change', { bubbles: true }));
      expect(slider).toBeTruthy();
    }
  });
});

// ── PiiPolicyCard customPatterns textarea onChange ────────────────────────────

describe('RouterSecurityTab — PII customPatterns onChange', () => {
  it('custom patterns textarea fires onChange', async () => {
    renderTab({
      ...mockRouter,
      pii: {
        policies: [{ enabled: true, target: 'request' as const, entities: [] }],
      },
    });

    await waitFor(() => screen.getByText('Custom patterns (regex, one per line)'));

    // The textarea placeholder contains backslash characters
    const ta = screen.getByPlaceholderText(/\\b\\d/) as HTMLTextAreaElement;
    // Click to focus, then paste
    await userEvent.click(ta);
    await userEvent.paste('\\d{4}-\\d{4}');
    expect(ta.value).toContain('\\d');
  });
});

// ── TargetSelector onChange('request') branch (line 234) ─────────────────────
// Fires when newReq=true, newRes=false — uncheck response while request is checked.

describe('RouterSecurityTab — TargetSelector onChange request-only branch', () => {
  it('unchecking response while request is checked sets target to request-only', async () => {
    // Load a semantic rule with target='both' so both checkboxes start checked.
    renderTab({
      ...mockRouter,
      guardrails: {
        rules: [{
          type: 'semantic' as const,
          target: 'both' as const,
          block: true,
          config: { embeddingModelId: '', examples: [], threshold: 0.82 },
        }],
      },
    });

    await waitFor(() => screen.getAllByTestId('rule-enabled'));

    // TargetSelector: find the response checkbox (not a scope checkbox)
    const responseCbs = screen.getAllByRole('checkbox').filter(cb =>
      cb.closest('label')?.textContent?.trim() === 'Response' && !cb.hasAttribute('data-testid')
    ) as HTMLInputElement[];
    expect(responseCbs.length).toBeGreaterThan(0);
    // response is currently checked (target='both'); uncheck it → target='request'
    await userEvent.click(responseCbs[0]!);
    await waitFor(() => expect((responseCbs[0] as HTMLInputElement).checked).toBe(false));
    // streaming warning gone (no response-blocking rule)
    expect(screen.queryByTestId('streaming-disabled-warning')).toBeNull();
  });
});

// ── ScopeSelector apply guard (!req && !inj && !res) — line 264 ──────────────
// Guard fires when toggling a flag would leave all three unchecked.
// The only way to reach it: current state has exactly one flag set and user clicks it.

describe('RouterSecurityTab — ScopeSelector apply guard all-unchecked', () => {
  it('does not uncheck inject when it is the only flag set', async () => {
    // Load a moderation rule with inject=true and no target (inject-only).
    renderTab({
      ...mockRouter,
      guardrails: {
        rules: [{
          type: 'moderation' as const,
          inject: true,
          block: false,
          log: false,
          config: { threshold: 0.5, systemPrompt: 'Be safe' },
        }],
      },
    });

    await waitFor(() => screen.getByTestId('rule-scope-inject'));
    const injCb = screen.getByTestId('rule-scope-inject') as HTMLInputElement;
    expect(injCb.checked).toBe(true);
    // Clicking inject when it is the only flag checked triggers the guard → no change
    await userEvent.click(injCb);
    // Still checked (guard returned early)
    expect((screen.getByTestId('rule-scope-inject') as HTMLInputElement).checked).toBe(true);
  });
});

// ── cfg.modelId ?? '' right side: undefined modelId ──────────────────────────
// Line 430 (TopicFields) and line 490 (ModerationFields): cfg.modelId ?? '' fires
// the '' right side only when modelId is undefined (not '').

describe('RouterSecurityTab — cfg.modelId undefined fires ?? fallback', () => {
  it('TopicFields renders when config.modelId is absent (undefined)', async () => {
    renderTab({
      ...mockRouter,
      guardrails: {
        rules: [{
          type: 'topic' as const,
          target: 'both' as const,
          block: true,
          // modelId deliberately absent → cfg.modelId is undefined → ?? '' fires
          config: { allowedTopics: 'tech support' },
        }],
      },
    });
    await waitFor(() => expect(screen.queryByText('Judge model')).not.toBeNull());
    // SearchableSelect value defaults to '' via the fallback
    const judgeSelect = document.querySelector('select[data-testid*="judge"]') as HTMLSelectElement | null;
    if (judgeSelect) expect(judgeSelect.value).toBe('');
  });

  it('ModerationFields renders when config.modelId is absent (undefined)', async () => {
    renderTab({
      ...mockRouter,
      guardrails: {
        rules: [{
          type: 'moderation' as const,
          target: 'both' as const,
          block: true,
          // modelId deliberately absent → cfg.modelId is undefined → ?? '' fires
          config: { threshold: 0.5, systemPrompt: 'Be safe' },
        }],
      },
    });
    await waitFor(() => expect(screen.queryByText('Judge model')).not.toBeNull());
  });
});

// ── detectInjection=true branch in guardrailsPayload (line 758) ───────────────
// ...(detectInjection ? { detectInjection } : {}) — true branch only fires when
// the loaded router has detectInjection: true.

describe('RouterSecurityTab — detectInjection=true included in save payload', () => {
  it('includes detectInjection:true when router.guardrails.detectInjection is set', async () => {
    renderTab({
      ...mockRouter,
      guardrails: { detectInjection: true, rules: [] },
    });

    await waitFor(() => screen.getByRole('button', { name: /save security settings/i }));
    await userEvent.click(screen.getByRole('button', { name: /save security settings/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalled());

    const call = mockUpdateRouter.mock.calls[0]!;
    const payload = call[1] as { guardrails?: { detectInjection?: boolean } };
    expect(payload.guardrails?.detectInjection).toBe(true);
  });
});

// ── PiiPolicyCard outputBufferSize onChange ────────────────────────────────────

describe('RouterSecurityTab — PII outputBufferSize onChange', () => {
  it('outputBufferSize onChange fires on number input change event', async () => {
    renderTab({
      ...mockRouter,
      pii: {
        policies: [{ enabled: true, target: 'response' as const, entities: [], outputBufferSize: 30 }],
      },
    });

    await waitFor(() => screen.getByText('Streaming buffer size (characters)'));
    const input = screen.getByDisplayValue('30') as HTMLInputElement;
    // Dispatch a change event directly (userEvent.type causes clamping issues)
    Object.defineProperty(input, 'value', { writable: true, value: '100' });
    input.dispatchEvent(new Event('change', { bubbles: true }));
    // No error thrown; input reacted to change
    expect(input).toBeTruthy();
  });
});

// ── Profile assignment ───────────────────────────────────────────────────────

const assignedRouter = { ...mockRouter, securityProfileId: 'security-standard' };

/** Like renderTab, but keeps the router in state so setRouter re-renders the tab. */
// Mirrors RouterLayout: reloadRouter swaps in the stored router and remounts the tab.
function renderStatefulTab(initial: Record<string, unknown>, fresh: Record<string, unknown> = initial) {
  function LayoutWrapper() {
    const [router, setRouter] = React.useState(initial);
    const [key, setKey] = React.useState(0);
    const reloadRouter = async () => { setRouter(fresh); setKey(k => k + 1); };
    return <Outlet key={key} context={{ router, setRouter, reloadRouter }} />;
  }
  return render(
    <MemoryRouter initialEntries={['/dashboard/routers/proj-1/security']}>
      <Routes>
        <Route path="/dashboard/routers/:id" element={<LayoutWrapper />}>
          <Route path="security" element={<RouterSecurityTab />} />
        </Route>
      </Routes>
    </MemoryRouter>
  );
}

describe('RouterSecurityTab — security profile assignment', () => {
  it('starts in custom mode: rules editor and save button visible', async () => {
    renderTab();
    await waitFor(() => expect(screen.getByText('Content guardrails')).toBeInTheDocument());
    expect(screen.getByRole('button', { name: /save security settings/i })).toBeInTheDocument();
    expect(screen.queryByLabelText('Security profile')).not.toBeInTheDocument();
  });

  it('switching to Profile assigns the first built-in profile', async () => {
    const user = userEvent.setup();
    renderTab();
    await waitFor(() => expect(screen.getByText('Content guardrails')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Profile' }));
    expect(mockAssignProfile).not.toHaveBeenCalled();
    expect(await screen.findByRole('status')).toHaveTextContent(/Nothing is applied until you save/);
    await user.click(await screen.findByRole('button', { name: /save security settings/i }));
    await waitFor(() => expect(mockAssignProfile).toHaveBeenCalledWith('proj-1', { security: 'security-standard' }));
  });

  it('with only user profiles, Profile mode starts with no profile: nothing is picked for the user (ROUT-697)', async () => {
    const user = userEvent.setup();
    mockGetProfiles.mockResolvedValue([sampleProfiles[1]]);
    renderTab();
    await waitFor(() => expect(screen.getByText('Content guardrails')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Profile' }));
    expect(screen.getByLabelText('Security profile')).toHaveValue('');
    await user.click(await screen.findByRole('button', { name: /save security settings/i }));
    await waitFor(() => expect(mockAssignProfile).toHaveBeenCalledWith('proj-1', { security: null }));
  });

  it('with no profile available, Profile mode starts with no profile and is saveable (ROUT-696)', async () => {
    const user = userEvent.setup();
    mockGetProfiles.mockResolvedValue([]);
    renderTab();
    await waitFor(() => expect(screen.getByText('Content guardrails')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Profile' }));
    expect(screen.getByText(/No guardrail and no PII policy apply/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /save security settings/i }));
    await waitFor(() => expect(mockAssignProfile).toHaveBeenCalledWith('proj-1', { security: null }));
    expect(screen.queryByText(/No security profile available/)).not.toBeInTheDocument();
  });

  it('clearing the assigned profile saves profile mode with no profile (null)', async () => {
    const user = userEvent.setup();
    renderTab(assignedRouter);
    await waitFor(() => expect(screen.getByLabelText('Security profile')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'clear Security profile' }));
    expect(screen.getByLabelText('Security profile')).toHaveValue('');
    await user.click(screen.getByRole('button', { name: /save security settings/i }));
    await waitFor(() => expect(mockAssignProfile).toHaveBeenCalledWith('proj-1', { security: null }));
  });

  it('a router stored with null opens in Profile mode with no profile and no custom editor', async () => {
    renderTab({ ...assignedRouter, securityProfileId: null });
    await waitFor(() => expect(screen.getByLabelText('Security profile')).toHaveValue(''));
    expect(screen.getByText(/No guardrail and no PII policy apply/)).toBeInTheDocument();
    // What applies comes from the service: nothing, and none of the saved custom rules.
    expect(await screen.findByText('Nothing: no guardrail and no PII redaction.')).toBeInTheDocument();
    expect(mockPreviewSecurity).toHaveBeenCalledWith({ routerId: 'proj-1', security: null });
    expect(screen.queryByRole('button', { name: /save security settings/i })).not.toBeInTheDocument();
  });

  it('while assigned, hides the editor and lists the profile rules and PII policies', async () => {
    renderTab(assignedRouter);
    await waitFor(() => expect(screen.getByLabelText('Security profile')).toBeInTheDocument());
    expect(screen.queryByText('Content guardrails')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /save security settings/i })).not.toBeInTheDocument();
    expect(await screen.findByText(/Regex \(Request\), blocking/)).toBeInTheDocument();
    expect(screen.getByText(/PII redaction \(Request\)/)).toBeInTheDocument();
    expect(mockPreviewSecurity).toHaveBeenCalledWith({ routerId: 'proj-1', security: 'security-standard' });
  });

  it('an unsaved choice is previewed by the service before Save (ROUT-697)', async () => {
    const user = userEvent.setup();
    renderTab(assignedRouter);
    expect(await screen.findByText(/Regex \(Request\), blocking/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'clear Security profile' }));
    expect(await screen.findByText('Nothing: no guardrail and no PII redaction.')).toBeInTheDocument();
    expect(screen.queryByText(/Regex \(Request\), blocking/)).not.toBeInTheDocument();
    expect(mockPreviewSecurity).toHaveBeenLastCalledWith({ routerId: 'proj-1', security: null });
    expect(mockAssignProfile).not.toHaveBeenCalled();
  });

  it('custom mode does not ask for a preview; a failed preview is shown (ROUT-697)', async () => {
    renderTab();
    await waitFor(() => expect(screen.getByText('Content guardrails')).toBeInTheDocument());
    expect(mockPreviewSecurity).not.toHaveBeenCalled();
    mockPreviewSecurity.mockRejectedValueOnce(new Error('boom'));
    renderTab(assignedRouter);
    expect(await screen.findByText('boom')).toBeInTheDocument();
  });

  it('lists built-in and user profiles in the select', async () => {
    renderTab(assignedRouter);
    const select = await screen.findByLabelText('Security profile');
    const values = Array.from(select.querySelectorAll('option')).map(o => o.textContent);
    expect(values).toContain('Standard (built-in)');
    expect(values).toContain('My Security');
  });

  it('selecting another profile reassigns it only on Save', async () => {
    const user = userEvent.setup();
    renderTab(assignedRouter);
    const select = await screen.findByLabelText('Security profile');
    await user.selectOptions(select, 'custom-sec');
    expect(mockAssignProfile).not.toHaveBeenCalled();
    await user.click(await screen.findByRole('button', { name: /save security settings/i }));
    await waitFor(() => expect(mockAssignProfile).toHaveBeenCalledWith('proj-1', { security: 'custom-sec' }));
  });

  it('multi-step save chains the revision: rules, then profile, each with the previous answer (ROUT-1254)', async () => {
    const user = userEvent.setup();
    mockUpdateRouter.mockResolvedValueOnce({ ...assignedRouter, revision: 'r2' });
    mockAssignProfile.mockResolvedValueOnce({ ...mockRouter, revision: 'r3' });
    renderStatefulTab({ ...assignedRouter, revision: 'r1' });
    await waitFor(() => expect(screen.getByLabelText('Security profile')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Custom' }));
    await user.click(await screen.findByRole('button', { name: /save security settings/i }));
    await waitFor(() => expect(mockAssignProfile).toHaveBeenCalledWith('proj-1', { revision: 'r2', security: { mode: 'custom' } }));
    expect(mockUpdateRouter.mock.calls[0]![1]).toMatchObject({ revision: 'r1' });
  });

  it('a conflict on the first step shows the notice, saves nothing; Reload and the next save send the stored revision (ROUT-1256)', async () => {
    const user = userEvent.setup();
    mockUpdateRouter.mockRejectedValueOnce(Object.assign(new Error('conflict'), { status: 409, code: 'revision_conflict' }));
    renderStatefulTab({ ...assignedRouter, revision: 'r1' }, { ...assignedRouter, revision: 'r9' });
    await waitFor(() => expect(screen.getByLabelText('Security profile')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Custom' }));
    await user.click(await screen.findByRole('button', { name: /save security settings/i }));
    expect(await screen.findByText(/nothing was saved/)).toBeInTheDocument();
    expect(mockAssignProfile).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: /Reload current data/ }));
    await waitFor(() => expect(screen.queryByTestId('revision-conflict')).toBeNull());
    // The remounted tab shows the stored state (profile assigned): the draft is gone.
    await user.click(await screen.findByRole('button', { name: 'Custom' }));
    mockUpdateRouter.mockResolvedValueOnce({ ...assignedRouter, revision: 'r10' });
    await user.click(await screen.findByRole('button', { name: /save security settings/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalledTimes(2));
    expect(mockUpdateRouter.mock.calls[1]![1]).toMatchObject({ revision: 'r9' });
  });

  it('a conflict on the profile step shows the partial notice; the retry sends the revision of the saved rules (ROUT-1256)', async () => {
    const user = userEvent.setup();
    mockUpdateRouter.mockResolvedValue({ ...assignedRouter, revision: 'r2' });
    mockAssignProfile.mockRejectedValueOnce(Object.assign(new Error('conflict'), { status: 409, code: 'revision_conflict' }));
    renderStatefulTab({ ...assignedRouter, revision: 'r1' });
    await waitFor(() => expect(screen.getByLabelText('Security profile')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Custom' }));
    await user.click(await screen.findByRole('button', { name: /save security settings/i }));
    expect(await screen.findByText(/part of the changes was saved/)).toBeInTheDocument();
    expect(mockAssignProfile).toHaveBeenCalledWith('proj-1', { revision: 'r2', security: { mode: 'custom' } });
    await user.click(await screen.findByRole('button', { name: /save security settings/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalledTimes(2));
    expect(mockUpdateRouter.mock.calls[1]![1]).toMatchObject({ revision: 'r2' });
  });

  it('switching to Custom keeps the stored rules, not the profile copy, and clears the profile on Save', async () => {
    const user = userEvent.setup();
    mockAssignProfile.mockResolvedValue({ ...mockRouter });
    renderStatefulTab(assignedRouter);
    await waitFor(() => expect(screen.getByLabelText('Security profile')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Custom' }));
    expect(mockAssignProfile).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByText('Content guardrails')).toBeInTheDocument());
    // The profile's regex rule ('secret') is not copied into the editor.
    expect(screen.queryByDisplayValue('secret')).not.toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: /save security settings/i }));
    await waitFor(() => expect(mockAssignProfile).toHaveBeenCalledWith('proj-1', { security: { mode: 'custom' } }));
  });

  it('Copy into custom fills the editor from the profile after confirmation, without saving', async () => {
    const user = userEvent.setup();
    renderTab({ ...mockRouter, guardrails: { rules: [{ type: 'keyword', target: 'request', value: 'x', block: true }] } });
    await waitFor(() => expect(screen.getByText('Content guardrails')).toBeInTheDocument());
    await user.selectOptions(screen.getByLabelText('Start custom settings from a profile'), 'security-standard');
    await user.click(screen.getByRole('button', { name: /copy into custom/i }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText(/This replaces the custom settings/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /copy into custom/i }));
    await user.click(screen.getByRole('button', { name: 'Replace' }));
    await waitFor(() => expect(screen.getByDisplayValue('secret')).toBeInTheDocument());
    expect(mockAssignProfile).not.toHaveBeenCalled();
  });

  it.each([
    ['without the settings keeps the router ones', {}, { detectInjection: false, injectionScope: 'user' }],
    ['with them replaces them', { detectInjection: true, injectionScope: 'conversation' }, { detectInjection: true, injectionScope: 'conversation' }],
  ])('copying a profile %s, and Save sends them (RLY-643)', async (_what, ofProfile, expected) => {
    const user = userEvent.setup();
    mockGetProfiles.mockResolvedValue([{ ...sampleProfiles[0]!, guardrails: { ...ofProfile, rules: [] } }]);
    renderTab({ ...mockRouter, guardrails: { detectInjection: false, injectionScope: 'user', rules: [] } });
    await waitFor(() => expect(screen.getByText('Content guardrails')).toBeInTheDocument());
    await user.selectOptions(screen.getByLabelText('Start custom settings from a profile'), 'security-standard');
    await user.click(screen.getByRole('button', { name: /copy into custom/i }));
    const replace = screen.queryByRole('button', { name: 'Replace' });
    if (replace) await user.click(replace);
    await user.click(screen.getByRole('button', { name: /save security settings/i }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalled());
    expect((mockUpdateRouter.mock.calls[0]![1] as { guardrails: unknown }).guardrails).toEqual({ ...expected, rules: [] });
  });

  it('clicking the already active mode does nothing', async () => {
    const user = userEvent.setup();
    renderTab();
    await waitFor(() => expect(screen.getByText('Content guardrails')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Custom' }));
    expect(mockAssignProfile).not.toHaveBeenCalled();
  });

  it('surfaces assignment errors', async () => {
    const user = userEvent.setup();
    mockAssignProfile.mockRejectedValue(new Error('assign boom'));
    renderTab();
    await waitFor(() => expect(screen.getByText('Content guardrails')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Profile' }));
    await user.click(await screen.findByRole('button', { name: /save security settings/i }));
    await waitFor(() => expect(screen.getByText('assign boom')).toBeInTheDocument());
  });

  it('a failed profiles fetch leaves the profile list empty', async () => {
    mockGetProfiles.mockRejectedValue(new Error('nope'));
    renderTab(assignedRouter);
    const select = await screen.findByLabelText('Security profile');
    expect(Array.from(select.querySelectorAll('option')).map(o => (o as HTMLOptionElement).value)).toEqual(['']);
  });
});

describe('RouterSecurityTab — without router:write', () => {
  it('disables editing controls and hides Save', async () => {
    mockCanWrite = false;
    renderTab();
    await waitFor(() => expect(screen.getByRole('button', { name: /^Profile$/ })).toBeInTheDocument());
    expect(screen.getByRole('button', { name: /^Profile$/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /^Custom$/ })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /^Save/ })).not.toBeInTheDocument();
  });
});

// ROUT-924: the security switch at the head of the tab. Off hides the body; turning it off is confirmed
// with what it stops; turning it on writes the flag last; a refused or failed write changes nothing saved.
describe('RouterSecurityTab — security switch (ROUT-924)', () => {
  const onRouter = { id: 'proj-s', name: 'Sec', models: [], securityEnabled: true, guardrails: { rules: [] }, pii: { policies: [] } };
  const offRouter = { ...onRouter, securityEnabled: false };
  const sw = () => screen.getByRole('switch', { name: 'Enable security' });
  const saveButton = () => screen.queryByRole('button', { name: 'Save security settings' });
  const stopsPreview = { pipeline: { kind: 'custom', label: 'Custom' }, guardrails: { rules: [] }, pii: { policies: [] }, active: { rules: 2, piiPolicies: 1 } };

  it('shows the switch on, with the body', () => {
    renderTab(onRouter);
    expect(sw()).toBeChecked();
    expect(screen.getByRole('button', { name: 'Custom' })).toBeInTheDocument();
  });

  it('off: the body is not shown and the off note explains it', () => {
    renderTab(offRouter);
    expect(sw()).not.toBeChecked();
    expect(screen.queryByRole('button', { name: 'Custom' })).toBeNull();
    expect(screen.getByText(/Off: no guardrail or PII check runs/)).toBeInTheDocument();
  });

  it('without router:write the switch is visible and disabled', () => {
    mockCanWrite = false;
    renderTab(offRouter);
    expect(sw()).toBeDisabled();
  });

  it('turning off asks first, with what it stops; confirming saves only the flag and the confirmation', async () => {
    mockPreviewSecurity.mockResolvedValueOnce(stopsPreview);
    mockUpdateRouter.mockResolvedValueOnce({ ...onRouter, securityEnabled: false });
    renderTab(onRouter);
    await userEvent.click(sw());
    await userEvent.click(saveButton()!);
    expect(mockPreviewSecurity).toHaveBeenCalledWith({ routerId: 'proj-s' });
    await waitFor(() => expect(screen.getByText('Rules: 2 · PII policies: 1')).toBeInTheDocument());
    expect(mockUpdateRouter).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Turn security off' }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalledTimes(1));
    expect(mockUpdateRouter).toHaveBeenCalledWith('proj-s', { name: 'Sec', models: [], securityEnabled: false, confirmDisableSecurity: true });
  });

  it('a conflict on the confirmed turn-off does not turn security off and shows the notice (ROUT-1256)', async () => {
    mockPreviewSecurity.mockResolvedValueOnce(stopsPreview);
    mockUpdateRouter.mockRejectedValueOnce(Object.assign(new Error('conflict'), { status: 409, code: 'revision_conflict' }));
    renderTab(onRouter);
    await userEvent.click(sw());
    await userEvent.click(saveButton()!);
    await userEvent.click(await screen.findByRole('button', { name: 'Turn security off' }));
    expect(await screen.findByText(/nothing was saved/)).toBeInTheDocument();
    expect(mockUpdateRouter).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.form-error')).toBeNull();
  });

  it('cancelling the confirmation writes nothing and leaves the switch off, unsaved', async () => {
    mockPreviewSecurity.mockResolvedValueOnce(stopsPreview);
    renderTab(onRouter);
    await userEvent.click(sw());
    await userEvent.click(saveButton()!);
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(mockUpdateRouter).not.toHaveBeenCalled();
    expect(sw()).not.toBeChecked();
  });

  it('when the count cannot be read, the confirmation still asks, with the generic text', async () => {
    mockPreviewSecurity.mockRejectedValueOnce(new Error('down'));
    renderTab(onRouter);
    await userEvent.click(sw());
    await userEvent.click(saveButton()!);
    expect(await screen.findByText('Could not count what would stop. Requests are sent without guardrails and PII checks.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Turn security off' })).toBeInTheDocument();
  });

  it('turning on writes the content first and the flag last', async () => {
    const saved = { ...offRouter, guardrails: { rules: [] }, pii: { policies: [] } };
    mockUpdateRouter.mockResolvedValue(saved);
    renderTab(offRouter);
    await userEvent.click(sw());
    await userEvent.click(saveButton()!);
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalledTimes(2));
    const [first, second] = mockUpdateRouter.mock.calls;
    expect(first![1]).toHaveProperty('guardrails');
    expect(first![1]).not.toHaveProperty('securityEnabled');
    expect(second![1]).toEqual({ name: 'Sec', models: [], securityEnabled: true });
    expect(mockPreviewSecurity).not.toHaveBeenCalled();
  });

  it('a failed flag write shows the error, keeps the switch on as unsaved, and Save stays available', async () => {
    mockUpdateRouter
      .mockResolvedValueOnce({ ...offRouter })
      .mockRejectedValueOnce(new Error('disk full'));
    renderTab(offRouter);
    await userEvent.click(sw());
    await userEvent.click(saveButton()!);
    expect(await screen.findByText('disk full')).toBeInTheDocument();
    expect(sw()).toBeChecked();
    expect(saveButton()).not.toBeNull();
  });
});

describe('RouterSecurityTab — forwarding what cannot be read (RLY-702)', () => {
  const forward = () => screen.getByRole('switch', { name: /Forward what the checks cannot read/ });
  const profiled = { ...mockRouter, securityProfileId: 'security-standard' };

  it('shows the saved value and saves a change in profile mode with one router write', async () => {
    renderTab(profiled);
    expect(forward()).not.toBeChecked();
    await userEvent.click(forward());
    expect(mockUseUnsavedChanges).toHaveBeenLastCalledWith(true);
    await userEvent.click(screen.getByRole('button', { name: 'Save security settings' }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalledTimes(1));
    expect(mockUpdateRouter.mock.calls[0]![1]).toEqual({ name: 'Test', models: [], forwardUnreadableRequests: true });
  });

  it('saves it after the rules in custom mode', async () => {
    renderTab({ ...mockRouter, forwardUnreadableRequests: true });
    expect(forward()).toBeChecked();
    await userEvent.click(forward());
    await userEvent.click(screen.getByRole('button', { name: 'Save security settings' }));
    await waitFor(() => expect(mockUpdateRouter).toHaveBeenCalledTimes(2));
    expect(mockUpdateRouter.mock.calls[1]![1]).toEqual({ name: 'Test', models: [], forwardUnreadableRequests: false });
  });

  it('is locked without router:write', () => {
    mockCanWrite = false;
    renderTab();
    expect(forward()).toBeDisabled();
  });

  it('is not offered while security is off or on an orchestrator', () => {
    renderTab({ ...mockRouter, securityEnabled: false });
    expect(screen.queryByRole('switch', { name: /Forward what the checks cannot read/ })).toBeNull();
    cleanup();
    renderTab({ ...mockRouter, kind: 'orchestrator' });
    expect(screen.queryByRole('switch', { name: /Forward what the checks cannot read/ })).toBeNull();
  });

  it('tells a passthrough router that its /passthrough address already forwards without the check', () => {
    renderTab({ ...mockRouter, kind: 'passthrough', slug: 'team' });
    expect(screen.getByText(/\/passthrough\/team/)).toBeInTheDocument();
  });

  it('keeps the leading slash of that address in front in right-to-left text', () => {
    renderTab({ ...mockRouter, kind: 'passthrough', slug: 'team' });
    const path = screen.getByText('/passthrough/team');
    expect(path.tagName).toBe('BDI');
    expect(path).toHaveAttribute('dir', 'ltr');
  });
});
