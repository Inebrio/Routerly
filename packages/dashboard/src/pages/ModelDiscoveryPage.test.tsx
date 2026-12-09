import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

vi.mock('../api', () => ({
  getModelCatalog: vi.fn(),
  getConnectionCatalog: vi.fn(),
  getConnections: vi.fn(),
  importCatalogModels: vi.fn(),
}));

const canMock = vi.hoisted(() => vi.fn((_p: string) => true));
vi.mock('../AuthContext', () => ({ useAuth: () => ({ can: canMock }) }));

// ponytail: mock MultiSelect as a plain <select multiple> so onChange fires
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

const navigateFn = vi.fn();
vi.mock('react-router-dom', async (importActual) => {
  const actual = await importActual<typeof import('react-router-dom')>();
  return { ...actual, useNavigate: () => navigateFn };
});

import { ModelDiscoveryPage } from './ModelDiscoveryPage';
import i18n from '../i18n';
import { getModelCatalog, getConnectionCatalog, getConnections, importCatalogModels } from '../api';

const mockGetCatalog = vi.mocked(getModelCatalog as () => Promise<unknown>);

function makeEntry(overrides: Record<string, unknown> = {}) {
  return {
    id: 'gpt-4o',
    name: 'GPT-4o',
    provider: 'openai',
    contextWindow: 128_000,
    pricing: { inputPer1kTokens: 0.005, outputPer1kTokens: 0.015 },
    isConfigured: false,
    local: false,
    embedding: false,
    ...overrides,
  };
}

function renderPage(url = '/dashboard/models/discovery') {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <ModelDiscoveryPage />
    </MemoryRouter>
  );
}

beforeEach(() => {
  localStorage.clear();
  mockGetCatalog.mockResolvedValue([makeEntry()]);
});

afterEach(() => { vi.clearAllMocks(); navigateFn.mockReset(); canMock.mockImplementation(() => true); });

describe('ModelDiscoveryPage — without model:read', () => {
  it('shows the no-permission state and never requests the catalog', async () => {
    canMock.mockImplementation(p => p !== 'model:read');
    renderPage();
    expect(await screen.findByText(/don't have permission to view models/i)).toBeTruthy();
    expect(mockGetCatalog).not.toHaveBeenCalled();
  });
});

// ── Loading state ──────────────────────────────────────────────────────────────

describe('ModelDiscoveryPage — loading', () => {
  it('shows spinner while loading', () => {
    mockGetCatalog.mockReturnValue(new Promise(() => {}));
    renderPage();
    expect(document.querySelector('.spinner')).toBeTruthy();
  });

  it('does not show count while loading', () => {
    mockGetCatalog.mockReturnValue(new Promise(() => {}));
    renderPage();
    // The count span ("N models") is not shown while loading; the header <p> contains "models"
    // so scope to the count span specifically (it's the only <span> with /\d+ models/ text)
    const countSpan = Array.from(document.querySelectorAll('span')).find(el =>
      /^\d+ models$/.test(el.textContent?.trim() ?? '')
    );
    expect(countSpan).toBeUndefined();
  });
});

// ── Error state ────────────────────────────────────────────────────────────────

describe('ModelDiscoveryPage — error state', () => {
  it('shows error message when getModelCatalog throws', async () => {
    mockGetCatalog.mockRejectedValue(new Error('Network error'));
    renderPage();
    await waitFor(() => expect(screen.queryByText(/Failed to load catalog: Network error/)).not.toBeNull());
  });
});

// ── Empty filtered state ───────────────────────────────────────────────────────

describe('ModelDiscoveryPage — empty filtered state', () => {
  it('shows no-match message when search has no results', async () => {
    renderPage();
    await waitFor(() => screen.getByPlaceholderText('Model ID or name…'));
    await userEvent.type(screen.getByPlaceholderText('Model ID or name…'), 'nonexistentxyz');
    await waitFor(() => expect(screen.queryByText('No models match your filters.')).not.toBeNull());
  });

  it('Reset filters button in empty state resets search', async () => {
    renderPage();
    await waitFor(() => screen.getByPlaceholderText('Model ID or name…'));
    await userEvent.type(screen.getByPlaceholderText('Model ID or name…'), 'nonexistentxyz');
    await waitFor(() => expect(screen.queryByText('No models match your filters.')).not.toBeNull());
    // Reset filters button appears in empty state
    const resetBtns = screen.getAllByRole('button', { name: 'Reset filters' });
    await userEvent.click(resetBtns[0]!);
    await waitFor(() => expect(screen.queryByText('gpt-4o')).not.toBeNull());
  });
});

// ── Loaded state ───────────────────────────────────────────────────────────────

describe('ModelDiscoveryPage — loaded state', () => {
  it('renders page header', async () => {
    renderPage();
    await waitFor(() => expect(screen.queryByText('Model discovery')).not.toBeNull());
  });

  it('renders model row with id, provider, context', async () => {
    renderPage();
    await waitFor(() => expect(screen.queryByText('gpt-4o')).not.toBeNull());
    // 'openai' appears in both MultiSelect option and provider badge — either is fine
    expect(screen.queryAllByText('openai').length).toBeGreaterThan(0);
    expect(screen.queryByText('128k')).not.toBeNull();
  });

  it('shows no notice about the catalog: the page lists the models only (ROUT-938)', async () => {
    mockGetCatalog.mockResolvedValue([makeEntry()]);
    renderPage();
    await waitFor(() => expect(screen.queryByText('gpt-4o')).not.toBeNull());
    expect(screen.queryByRole('note')).toBeNull();
  });

  it('shows total count when no filter active', async () => {
    renderPage();
    await waitFor(() => expect(screen.queryByText('1 models')).not.toBeNull());
  });

  it('shows model name when different from id', async () => {
    renderPage();
    await waitFor(() => expect(screen.queryByText('GPT-4o')).not.toBeNull());
  });

  it('does not show name when name equals id', async () => {
    mockGetCatalog.mockResolvedValue([makeEntry({ id: 'gpt-4o', name: 'gpt-4o' })]);
    renderPage();
    await waitFor(() => expect(screen.queryByText('gpt-4o')).not.toBeNull());
    // name===id → name span not rendered
    const nameCells = Array.from(document.querySelectorAll('td')).filter(td =>
      td.querySelector('span.mono')?.textContent === 'gpt-4o'
    );
    expect(nameCells.length).toBeGreaterThan(0);
  });

  it('shows "Configured" badge when isConfigured=true', async () => {
    mockGetCatalog.mockResolvedValue([makeEntry({ isConfigured: true })]);
    renderPage();
    await waitFor(() => expect(screen.queryByText('Configured')).not.toBeNull());
  });

  it('shows the same kind badge as the Models table (kind or legacy flag)', async () => {
    mockGetCatalog.mockResolvedValue([makeEntry({ id: 'e1', embedding: true }), makeEntry({ id: 'd1', kind: 'decision' }), makeEntry({ id: 'c1' })]);
    renderPage();
    await waitFor(() => expect(screen.queryByText('e1')).not.toBeNull());
    expect(screen.getAllByText('Embedding').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Decision').length).toBeGreaterThan(0);
  });

  it('shows HardDrive icon (local badge) when local=true', async () => {
    mockGetCatalog.mockResolvedValue([makeEntry({ local: true })]);
    renderPage();
    await waitFor(() => expect(screen.queryByText('gpt-4o')).not.toBeNull());
    // local=true → HardDrive icon rendered inside a span with title
    const localBadge = document.querySelector('[title="Runs locally"]');
    expect(localBadge).toBeTruthy();
  });

  it('shows "free" for local models instead of price', async () => {
    mockGetCatalog.mockResolvedValue([makeEntry({ local: true })]);
    renderPage();
    await waitFor(() => {
      const freeCells = screen.getAllByText('free');
      expect(freeCells.length).toBeGreaterThan(0);
    });
  });

  it('ROUT-1353: a subscription entry shows the label, not "free", and is not in the Free filter', async () => {
    mockGetCatalog.mockResolvedValue([makeEntry({ id: 'sub-model', billing: 'subscription', pricing: { inputPer1kTokens: 0, outputPer1kTokens: 0 } })]);
    renderPage();
    await waitFor(() => expect(screen.queryByText('sub-model')).not.toBeNull());
    expect(screen.getAllByText('Included in the subscription').length).toBe(2);
    expect(screen.queryByText('free')).toBeNull();
    await userEvent.click(screen.getByText('Free'));
    await waitFor(() => expect(screen.queryByText('sub-model')).toBeNull());
  });

  it('ROUT-547: an entry with no published price says "Not tracked" in both price columns, not 0 and not free', async () => {
    mockGetCatalog.mockResolvedValue([makeEntry({ id: 'auto/best-coding', pricing: null })]);
    renderPage();
    await waitFor(() => expect(screen.getAllByText('Not tracked')).toHaveLength(2));
    expect(screen.queryByText('free')).toBeNull();
  });

  it('formats context as M when >= 1M', async () => {
    mockGetCatalog.mockResolvedValue([makeEntry({ contextWindow: 1_000_000 })]);
    renderPage();
    await waitFor(() => expect(screen.queryByText('1.0M')).not.toBeNull());
  });

  it('shows — when contextWindow is 0', async () => {
    mockGetCatalog.mockResolvedValue([makeEntry({ contextWindow: 0 })]);
    renderPage();
    await waitFor(() => expect(screen.queryByText('—')).not.toBeNull());
  });

  it('formats price correctly for high-cost model (>= $10/1M)', async () => {
    mockGetCatalog.mockResolvedValue([makeEntry({ pricing: { inputPer1kTokens: 0.015, outputPer1kTokens: 0.06 } })]);
    renderPage();
    await waitFor(() => expect(screen.queryByText('$15')).not.toBeNull());
    expect(screen.queryByText('$60')).not.toBeNull();
  });

  it('formats price correctly for mid-range model ($1-$10/1M)', async () => {
    mockGetCatalog.mockResolvedValue([makeEntry({ pricing: { inputPer1kTokens: 0.003, outputPer1kTokens: 0.006 } })]);
    renderPage();
    await waitFor(() => expect(screen.queryByText('$3')).not.toBeNull());
  });

  it('formats price correctly for low-cost model (< $1/1M)', async () => {
    mockGetCatalog.mockResolvedValue([makeEntry({ pricing: { inputPer1kTokens: 0.0001, outputPer1kTokens: 0.0002 } })]);
    renderPage();
    await waitFor(() => expect(screen.queryByText('$0.1')).not.toBeNull());
  });

  it('formats price as "free" when inputPer1kTokens is 0', async () => {
    mockGetCatalog.mockResolvedValue([makeEntry({ local: false, pricing: { inputPer1kTokens: 0, outputPer1kTokens: 0 } })]);
    renderPage();
    await waitFor(() => {
      const freeCells = screen.getAllByText('free');
      expect(freeCells.length).toBeGreaterThan(0);
    });
  });

  it('ROUT-1107: a zero price is translated like the local one (no English "free" in Italian)', async () => {
    mockGetCatalog.mockResolvedValue([makeEntry({ id: 'text-embedding-3-small', local: false, pricing: { inputPer1kTokens: 0.00002, outputPer1kTokens: 0 } })]);
    await i18n.changeLanguage('it');
    try {
      renderPage();
      await waitFor(() => expect(screen.getAllByText('gratuito')).toHaveLength(1));
      expect(screen.queryByText('free')).toBeNull();
    } finally { await i18n.changeLanguage('en'); }
  });

  it('Add button navigates to model form with provider and modelId params', async () => {
    renderPage();
    await waitFor(() => screen.getByRole('button', { name: 'Add' }));
    await userEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(navigateFn).toHaveBeenCalledWith(
      expect.stringContaining('provider=openai'),
      expect.objectContaining({ state: expect.objectContaining({ catalogEntry: expect.anything() }) })
    );
  });

  it('row click adds the model, same as the Add button', async () => {
    renderPage();
    await waitFor(() => screen.getByRole('button', { name: 'Add' }));
    await userEvent.click(screen.getAllByText('gpt-4o')[0]!);
    expect(navigateFn).toHaveBeenCalledWith(
      expect.stringContaining('modelId=gpt-4o'),
      expect.objectContaining({ state: expect.objectContaining({ catalogEntry: expect.anything() }) })
    );
  });

  it('"Add again" text when isConfigured=true', async () => {
    mockGetCatalog.mockResolvedValue([makeEntry({ isConfigured: true })]);
    renderPage();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Add again' })).not.toBeNull());
  });
});

// ── Back navigation ────────────────────────────────────────────────────────────

describe('ModelDiscoveryPage — back navigation', () => {
  it('Add carries the connection and from=discover to the model form', async () => {
    const user = userEvent.setup();
    vi.mocked(getConnections as () => Promise<unknown>).mockResolvedValue([{ id: 'c1', label: 'Main', providerId: 'openai', enabled: true }]);
    vi.mocked(getConnectionCatalog as () => Promise<unknown>).mockResolvedValue([{ ...makeEntry(), isConfigured: undefined, present: false }]);
    renderPage('/dashboard/models/discover?connection=c1');
    await waitFor(() => screen.getByText('GPT-4o'));
    await user.click(screen.getAllByRole('button', { name: /add/i })[0]!);
    expect(navigateFn).toHaveBeenCalledWith(
      expect.stringContaining('&connection=c1&from=discover'),
      expect.anything(),
    );
  });

  it('navigates to models page on back button click', async () => {
    renderPage();
    await waitFor(() => screen.getByText('Back to Models'));
    await userEvent.click(screen.getByText('Back to Models').closest('button')!);
    expect(navigateFn).toHaveBeenCalledWith('/dashboard/models');
  });
});

// ── Search filter ──────────────────────────────────────────────────────────────

describe('ModelDiscoveryPage — search', () => {
  it('filters by model id substring', async () => {
    mockGetCatalog.mockResolvedValue([
      makeEntry({ id: 'gpt-4o', name: 'GPT-4o' }),
      makeEntry({ id: 'claude-3', provider: 'anthropic', name: 'Claude 3' }),
    ]);
    renderPage();
    await waitFor(() => screen.getByPlaceholderText('Model ID or name…'));
    await userEvent.type(screen.getByPlaceholderText('Model ID or name…'), 'gpt');
    await waitFor(() => {
      expect(screen.queryByText('gpt-4o')).not.toBeNull();
      expect(screen.queryByText('claude-3')).toBeNull();
    });
  });

  it('filters by model name (case-insensitive)', async () => {
    mockGetCatalog.mockResolvedValue([
      makeEntry({ id: 'gpt-4o', name: 'GPT-4o' }),
      makeEntry({ id: 'claude-3', provider: 'anthropic', name: 'Claude 3' }),
    ]);
    renderPage();
    await waitFor(() => screen.getByPlaceholderText('Model ID or name…'));
    await userEvent.type(screen.getByPlaceholderText('Model ID or name…'), 'claude');
    await waitFor(() => {
      expect(screen.queryByText('claude-3')).not.toBeNull();
      expect(screen.queryByText('gpt-4o')).toBeNull();
    });
  });

  it('clear (X) button clears search', async () => {
    renderPage();
    await waitFor(() => screen.getByPlaceholderText('Model ID or name…'));
    await userEvent.type(screen.getByPlaceholderText('Model ID or name…'), 'gpt');
    await waitFor(() => screen.getByRole('button', { name: '' })); // X button
    const xBtn = Array.from(document.querySelectorAll('button')).find(b =>
      b.querySelector('svg') && b.style.position === 'absolute'
    ) as HTMLElement;
    expect(xBtn).toBeTruthy();
    await userEvent.click(xBtn);
    await waitFor(() => {
      const input = screen.getByPlaceholderText('Model ID or name…') as HTMLInputElement;
      expect(input.value).toBe('');
    });
  });
});

// ── Provider filter ────────────────────────────────────────────────────────────

describe('ModelDiscoveryPage — provider filter', () => {
  it('filters by selected provider', async () => {
    mockGetCatalog.mockResolvedValue([
      makeEntry({ id: 'gpt-4o', provider: 'openai' }),
      makeEntry({ id: 'claude-3', provider: 'anthropic' }),
    ]);
    renderPage();
    await waitFor(() => screen.getByTestId('multiselect-All providers'));
    const select = screen.getByTestId('multiselect-All providers') as HTMLSelectElement;
    await userEvent.selectOptions(select, ['openai']);
    await waitFor(() => {
      expect(screen.queryByText('gpt-4o')).not.toBeNull();
      expect(screen.queryByText('claude-3')).toBeNull();
    });
  });
});

// ── Context filter ────────────────────────────────────────────────────────────

describe('ModelDiscoveryPage — context filter', () => {
  it('small filter (<32k) shows only small-context models', async () => {
    mockGetCatalog.mockResolvedValue([
      makeEntry({ id: 'small-model', contextWindow: 8_000 }),
      makeEntry({ id: 'big-model', contextWindow: 128_000 }),
    ]);
    renderPage();
    await waitFor(() => screen.getByText('< 32k'));
    await userEvent.click(screen.getByText('< 32k'));
    await waitFor(() => {
      expect(screen.queryByText('small-model')).not.toBeNull();
      expect(screen.queryByText('big-model')).toBeNull();
    });
  });

  it('medium filter (32k-200k) shows medium-context models', async () => {
    mockGetCatalog.mockResolvedValue([
      makeEntry({ id: 'small-model', contextWindow: 8_000 }),
      makeEntry({ id: 'mid-model', contextWindow: 128_000 }),
      makeEntry({ id: 'xl-model', contextWindow: 2_000_000 }),
    ]);
    renderPage();
    await waitFor(() => screen.getByText('32k–200k'));
    await userEvent.click(screen.getByText('32k–200k'));
    await waitFor(() => {
      expect(screen.queryByText('mid-model')).not.toBeNull();
      expect(screen.queryByText('small-model')).toBeNull();
      expect(screen.queryByText('xl-model')).toBeNull();
    });
  });

  it('large filter (200k-1M) shows large-context models', async () => {
    mockGetCatalog.mockResolvedValue([
      makeEntry({ id: 'mid-model', contextWindow: 128_000 }),
      makeEntry({ id: 'large-model', contextWindow: 500_000 }),
    ]);
    renderPage();
    await waitFor(() => screen.getByText('200k–1M'));
    await userEvent.click(screen.getByText('200k–1M'));
    await waitFor(() => {
      expect(screen.queryByText('large-model')).not.toBeNull();
      expect(screen.queryByText('mid-model')).toBeNull();
    });
  });

  it('xl filter (>1M) shows xl-context models', async () => {
    mockGetCatalog.mockResolvedValue([
      makeEntry({ id: 'large-model', contextWindow: 500_000 }),
      makeEntry({ id: 'xl-model', contextWindow: 2_000_000 }),
    ]);
    renderPage();
    await waitFor(() => screen.getByText('> 1M'));
    await userEvent.click(screen.getByText('> 1M'));
    await waitFor(() => {
      expect(screen.queryByText('xl-model')).not.toBeNull();
      expect(screen.queryByText('large-model')).toBeNull();
    });
  });
});

// ── Price filter ───────────────────────────────────────────────────────────────

describe('ModelDiscoveryPage — price filter', () => {
  it('free filter shows only local models', async () => {
    mockGetCatalog.mockResolvedValue([
      makeEntry({ id: 'local-model', local: true }),
      makeEntry({ id: 'paid-model', local: false, pricing: { inputPer1kTokens: 0.003, outputPer1kTokens: 0.006 } }),
    ]);
    renderPage();
    await waitFor(() => screen.getByText('Free'));
    await userEvent.click(screen.getByText('Free'));
    await waitFor(() => {
      expect(screen.queryByText('local-model')).not.toBeNull();
      expect(screen.queryByText('paid-model')).toBeNull();
    });
  });

  it('low filter (<$1/1M) shows cheap non-local models', async () => {
    mockGetCatalog.mockResolvedValue([
      makeEntry({ id: 'cheap', local: false, pricing: { inputPer1kTokens: 0.0003, outputPer1kTokens: 0.0006 } }),
      makeEntry({ id: 'expensive', local: false, pricing: { inputPer1kTokens: 0.01, outputPer1kTokens: 0.02 } }),
    ]);
    renderPage();
    await waitFor(() => screen.getByText('< $1'));
    await userEvent.click(screen.getByText('< $1'));
    await waitFor(() => {
      expect(screen.queryByText('cheap')).not.toBeNull();
      expect(screen.queryByText('expensive')).toBeNull();
    });
  });

  it('mid filter ($1-$5/1M) shows mid-range models', async () => {
    mockGetCatalog.mockResolvedValue([
      makeEntry({ id: 'mid', local: false, pricing: { inputPer1kTokens: 0.003, outputPer1kTokens: 0.006 } }),
      makeEntry({ id: 'cheap', local: false, pricing: { inputPer1kTokens: 0.0003, outputPer1kTokens: 0.0006 } }),
    ]);
    renderPage();
    await waitFor(() => screen.getByText('$1–$5'));
    await userEvent.click(screen.getByText('$1–$5'));
    await waitFor(() => {
      expect(screen.queryByText('mid')).not.toBeNull();
      expect(screen.queryByText('cheap')).toBeNull();
    });
  });

  it('high filter (>$5/1M) shows expensive models', async () => {
    mockGetCatalog.mockResolvedValue([
      makeEntry({ id: 'expensive', local: false, pricing: { inputPer1kTokens: 0.01, outputPer1kTokens: 0.02 } }),
      makeEntry({ id: 'mid', local: false, pricing: { inputPer1kTokens: 0.003, outputPer1kTokens: 0.006 } }),
    ]);
    renderPage();
    await waitFor(() => screen.getByText('> $5'));
    await userEvent.click(screen.getByText('> $5'));
    await waitFor(() => {
      expect(screen.queryByText('expensive')).not.toBeNull();
      expect(screen.queryByText('mid')).toBeNull();
    });
  });
});

// ── Toggle filters ────────────────────────────────────────────────────────────

describe('ModelDiscoveryPage — toggle filters', () => {
  it('Configured toggle shows only configured models', async () => {
    mockGetCatalog.mockResolvedValue([
      makeEntry({ id: 'configured', isConfigured: true }),
      makeEntry({ id: 'unconfigured', isConfigured: false }),
    ]);
    renderPage();
    // 'Configured' appears in both filter button and row badge; target the button by role
    await waitFor(() => screen.getByRole('button', { name: 'Configured' }));
    await userEvent.click(screen.getByRole('button', { name: 'Configured' }));
    await waitFor(() => {
      expect(screen.queryByText('configured')).not.toBeNull();
      expect(screen.queryByText('unconfigured')).toBeNull();
    });
  });

  it('Type filter shows only models of that type', async () => {
    mockGetCatalog.mockResolvedValue([
      makeEntry({ id: 'embed-model', embedding: true }),
      makeEntry({ id: 'chat-model', embedding: false }),
    ]);
    renderPage();
    await waitFor(() => screen.getByRole('radio', { name: 'Embedding' }));
    await userEvent.click(screen.getByRole('radio', { name: 'Embedding' }));
    await waitFor(() => {
      expect(screen.queryByText('embed-model')).not.toBeNull();
      expect(screen.queryByText('chat-model')).toBeNull();
    });
  });
});

// ── Reset filters ──────────────────────────────────────────────────────────────

describe('ModelDiscoveryPage — reset filters', () => {
  it('Reset filters button appears when any filter is active', async () => {
    renderPage();
    await waitFor(() => screen.getByRole('button', { name: 'Configured' }));
    await userEvent.click(screen.getByRole('button', { name: 'Configured' }));
    // There may be two Reset buttons (filter-bar + empty-state); either means it appeared
    await waitFor(() => expect(screen.queryAllByRole('button', { name: 'Reset filters' }).length).toBeGreaterThan(0));
  });

  it('Reset filters button clears all filters and shows all models', async () => {
    mockGetCatalog.mockResolvedValue([
      makeEntry({ id: 'configured', isConfigured: true }),
      makeEntry({ id: 'unconfigured', isConfigured: false }),
    ]);
    renderPage();
    await waitFor(() => screen.getByRole('button', { name: 'Configured' }));
    await userEvent.click(screen.getByRole('button', { name: 'Configured' }));
    await waitFor(() => expect(screen.queryAllByRole('button', { name: 'Reset filters' }).length).toBeGreaterThan(0));
    // Click the first Reset filters button (filter-bar one)
    await userEvent.click(screen.getAllByRole('button', { name: 'Reset filters' })[0]!);
    await waitFor(() => {
      expect(screen.queryByText('configured')).not.toBeNull();
      expect(screen.queryByText('unconfigured')).not.toBeNull();
    });
  });
});

// ── Sorting ────────────────────────────────────────────────────────────────────

// Helper: click a sortable <th> by its label text (avoids ambiguity with FilterLabel spans)
function clickTh(label: string) {
  const th = Array.from(document.querySelectorAll('thead th')).find(
    el => el.textContent?.includes(label)
  ) as HTMLElement | undefined;
  if (!th) throw new Error(`<th> with text "${label}" not found`);
  return userEvent.click(th);
}

describe('ModelDiscoveryPage — sorting', () => {
  it('clicking Provider header sorts by provider', async () => {
    mockGetCatalog.mockResolvedValue([
      makeEntry({ id: 'b-model', provider: 'openai' }),
      makeEntry({ id: 'a-model', provider: 'anthropic' }),
    ]);
    renderPage();
    await waitFor(() => expect(document.querySelector('thead')).not.toBeNull());
    await clickTh('Provider');
    // anthropic should come before openai in asc order
    await waitFor(() => {
      const rows = Array.from(document.querySelectorAll('tbody tr'));
      const firstProvider = rows[0]?.querySelector('.badge')?.textContent;
      expect(firstProvider).toBe('anthropic');
    });
  });

  it('clicking Provider header twice reverses sort direction', async () => {
    mockGetCatalog.mockResolvedValue([
      makeEntry({ id: 'b-model', provider: 'openai' }),
      makeEntry({ id: 'a-model', provider: 'anthropic' }),
    ]);
    renderPage();
    await waitFor(() => expect(document.querySelector('thead')).not.toBeNull());
    await clickTh('Provider');
    await clickTh('Provider');
    await waitFor(() => {
      const rows = Array.from(document.querySelectorAll('tbody tr'));
      const firstProvider = rows[0]?.querySelector('.badge')?.textContent;
      expect(firstProvider).toBe('openai');
    });
  });

  it('clicking Context header sorts by contextWindow', async () => {
    mockGetCatalog.mockResolvedValue([
      makeEntry({ id: 'big', contextWindow: 200_000 }),
      makeEntry({ id: 'small', contextWindow: 8_000 }),
    ]);
    renderPage();
    await waitFor(() => expect(document.querySelector('thead')).not.toBeNull());
    await clickTh('Context');
    await waitFor(() => {
      const rows = Array.from(document.querySelectorAll('tbody tr'));
      const firstId = rows[0]?.querySelector('.mono')?.textContent;
      expect(firstId).toBe('small');
    });
  });

  it('clicking Input / 1M header sorts by input price', async () => {
    mockGetCatalog.mockResolvedValue([
      makeEntry({ id: 'expensive', pricing: { inputPer1kTokens: 0.01, outputPer1kTokens: 0.02 } }),
      makeEntry({ id: 'cheap', pricing: { inputPer1kTokens: 0.001, outputPer1kTokens: 0.002 } }),
    ]);
    renderPage();
    await waitFor(() => expect(document.querySelector('thead')).not.toBeNull());
    await clickTh('Input / 1M');
    await waitFor(() => {
      const rows = Array.from(document.querySelectorAll('tbody tr'));
      const firstId = rows[0]?.querySelector('.mono')?.textContent;
      expect(firstId).toBe('cheap');
    });
  });

  it('clicking Output / 1M header sorts by output price', async () => {
    mockGetCatalog.mockResolvedValue([
      makeEntry({ id: 'expensive', pricing: { inputPer1kTokens: 0.01, outputPer1kTokens: 0.03 } }),
      makeEntry({ id: 'cheap', pricing: { inputPer1kTokens: 0.001, outputPer1kTokens: 0.002 } }),
    ]);
    renderPage();
    await waitFor(() => expect(document.querySelector('thead')).not.toBeNull());
    await clickTh('Output / 1M');
    await waitFor(() => {
      const rows = Array.from(document.querySelectorAll('tbody tr'));
      const firstId = rows[0]?.querySelector('.mono')?.textContent;
      expect(firstId).toBe('cheap');
    });
  });

  it('clicking Model header sorts by model id', async () => {
    mockGetCatalog.mockResolvedValue([
      makeEntry({ id: 'z-model', provider: 'openai' }),
      makeEntry({ id: 'a-model', provider: 'openai' }),
    ]);
    renderPage();
    await waitFor(() => expect(document.querySelector('thead')).not.toBeNull());
    // Default sort is already model/asc; click Provider first to change col, then click Model to get asc
    await clickTh('Provider');
    await clickTh('Model');
    await waitFor(() => {
      const rows = Array.from(document.querySelectorAll('tbody tr'));
      const firstId = rows[0]?.querySelector('.mono')?.textContent;
      expect(firstId).toBe('a-model');
    });
  });
});

// ── Pagination ─────────────────────────────────────────────────────────────────

describe('ModelDiscoveryPage — pagination', () => {
  it('shows pagination controls when entries exceed PAGE_SIZE (25)', async () => {
    const entries = Array.from({ length: 30 }, (_, i) =>
      makeEntry({ id: `model-${i}`, provider: 'openai' })
    );
    mockGetCatalog.mockResolvedValue(entries);
    renderPage();
    await waitFor(() => expect(screen.queryByText('Prev')).not.toBeNull());
    expect(screen.queryByText('Next')).not.toBeNull();
  });

  it('shows count range: 1-25 of 30', async () => {
    const entries = Array.from({ length: 30 }, (_, i) =>
      makeEntry({ id: `model-${i}`, provider: 'openai' })
    );
    mockGetCatalog.mockResolvedValue(entries);
    renderPage();
    await waitFor(() => expect(screen.queryByText('1–25 of 30')).not.toBeNull());
  });

  it('Prev button is disabled on first page', async () => {
    const entries = Array.from({ length: 30 }, (_, i) =>
      makeEntry({ id: `model-${i}`, provider: 'openai' })
    );
    mockGetCatalog.mockResolvedValue(entries);
    renderPage();
    await waitFor(() => expect(screen.queryByText('Prev')).not.toBeNull());
    const prevBtn = screen.getByText('Prev').closest('button') as HTMLButtonElement;
    expect(prevBtn.disabled).toBe(true);
  });

  it('clicking Next shows page 2 and updates count', async () => {
    const entries = Array.from({ length: 30 }, (_, i) =>
      makeEntry({ id: `model-${i}`, provider: 'openai' })
    );
    mockGetCatalog.mockResolvedValue(entries);
    renderPage();
    await waitFor(() => screen.getByText('Next'));
    await userEvent.click(screen.getByText('Next'));
    await waitFor(() => expect(screen.queryByText('26–30 of 30')).not.toBeNull());
  });

  it('Next button is disabled on last page', async () => {
    const entries = Array.from({ length: 30 }, (_, i) =>
      makeEntry({ id: `model-${i}`, provider: 'openai' })
    );
    mockGetCatalog.mockResolvedValue(entries);
    renderPage();
    await waitFor(() => screen.getByText('Next'));
    await userEvent.click(screen.getByText('Next'));
    await waitFor(() => expect(screen.queryByText('26–30 of 30')).not.toBeNull());
    const nextBtn = screen.getByText('Next').closest('button') as HTMLButtonElement;
    expect(nextBtn.disabled).toBe(true);
  });

  it('clicking Prev returns to page 1', async () => {
    const entries = Array.from({ length: 30 }, (_, i) =>
      makeEntry({ id: `model-${i}`, provider: 'openai' })
    );
    mockGetCatalog.mockResolvedValue(entries);
    renderPage();
    await waitFor(() => screen.getByText('Next'));
    await userEvent.click(screen.getByText('Next'));
    await waitFor(() => expect(screen.queryByText('26–30 of 30')).not.toBeNull());
    await userEvent.click(screen.getByText('Prev'));
    await waitFor(() => expect(screen.queryByText('1–25 of 30')).not.toBeNull());
  });

  it('filter change resets to page 1', async () => {
    const entries = Array.from({ length: 30 }, (_, i) =>
      makeEntry({ id: `model-${i}`, provider: 'openai' })
    );
    mockGetCatalog.mockResolvedValue(entries);
    renderPage();
    await waitFor(() => screen.getByText('Next'));
    await userEvent.click(screen.getByText('Next'));
    await waitFor(() => expect(screen.queryByText('26–30 of 30')).not.toBeNull());
    // Change context filter → resets to page 1
    await userEvent.click(screen.getByText('< 32k'));
    await waitFor(() => expect(screen.queryByText('26–30 of 30')).toBeNull());
  });
});

// ── Import mode (?connection=ID, ROUT-768) ─────────────────────────────────────

describe('ModelDiscoveryPage — import into a connection', () => {
  const mockConnCatalog = vi.mocked(getConnectionCatalog as () => Promise<unknown>);
  const imp = () => vi.mocked(importCatalogModels as () => Promise<unknown>);
  const entry = (id: string, present = false) => { const { isConfigured: _x, ...e } = makeEntry({ id }) as Record<string, unknown>; return { ...e, present }; };
  function renderImport() {
    return render(
      <MemoryRouter initialEntries={['/dashboard/models/discover?connection=c1']}>
        <ModelDiscoveryPage />
      </MemoryRouter>
    );
  }
  beforeEach(() => {
    canMock.mockImplementation(() => true);
    vi.mocked(getConnections as () => Promise<unknown>).mockResolvedValue([{ id: 'c1', label: 'Main', providerId: 'openai', enabled: true }]);
    mockConnCatalog.mockResolvedValue([entry('a'), entry('b'), entry('done', true)]);
  });

  it('asks the catalog of the connection, selects several rows, imports enabled and stays on the page', async () => {
    imp().mockResolvedValue({ added: ['Main/a', 'Main/b'], skipped: [] });
    const user = userEvent.setup();
    renderImport();
    expect(await screen.findByText('Import into Main')).toBeTruthy();
    expect(mockConnCatalog).toHaveBeenCalledWith('c1');
    expect(mockGetCatalog).not.toHaveBeenCalled();
    expect((screen.getByLabelText('Select done') as HTMLInputElement).disabled).toBe(true);
    expect(screen.getAllByText('Already imported')).toHaveLength(2); // filter button and row badge
    await user.click(screen.getByLabelText('Select a'));
    await user.click(screen.getByLabelText('Select b'));
    expect(screen.getByText('2 selected')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: /import selected/i }));
    expect(imp()).toHaveBeenCalledWith('c1', ['a', 'b'], true, undefined);
    expect(await screen.findByText(/2 models imported into Main/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Go to the models of this connection' }).getAttribute('href')).toBe('/dashboard/connections/c1');
    expect(navigateFn).not.toHaveBeenCalled();
    expect(mockConnCatalog).toHaveBeenCalledTimes(2); // reloaded: stays in the catalog
    expect(screen.queryByText('2 selected')).toBeNull();
  });

  it('a provider with no catalog models is not an error: the localized empty state, no raw English message (ROUT-299)', async () => {
    mockConnCatalog.mockRejectedValue(Object.assign(new Error('The catalog has no models for provider "x"; add the model by hand'), { status: 422, code: 'connection_without_catalog' }));
    renderImport();
    expect(await screen.findByText('No models to offer')).toBeTruthy(); // models.discovery.empty.noneTitle
    expect(screen.queryByText(/has no models/)).toBeNull();
    expect(screen.queryByText(/Could not load|Failed to load/i)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('No models match your filters.')).toBeNull();
  });

  it('connection mode with no catalog models: the empty state says the catalog lists none for this provider (ROUT-953)', async () => {
    mockConnCatalog.mockRejectedValue(Object.assign(new Error('x'), { status: 422, code: 'connection_without_catalog' }));
    renderImport();
    expect(await screen.findByText("The catalog lists no models for this provider: add the model by hand with the provider's id")).toBeTruthy();
    expect(screen.queryByText('The catalog has no model to offer here. Add the model by hand.')).toBeNull();
  });

  it('"Import as": default sends no kind, a chosen kind is sent', async () => {
    imp().mockResolvedValue({ added: ['Main/a'], skipped: [] });
    const user = userEvent.setup();
    renderImport();
    await user.click(await screen.findByLabelText('Select a'));
    expect((screen.getByRole('radio', { name: 'As in catalog' }) as HTMLInputElement).getAttribute('aria-checked')).toBe('true');
    await user.click(screen.getByRole('button', { name: /import selected/i }));
    expect(imp()).toHaveBeenLastCalledWith('c1', ['a'], true, undefined);
    await user.click(await screen.findByLabelText('Select a'));
    await user.click(within(screen.getByRole('radiogroup', { name: 'Import as' })).getByRole('radio', { name: 'Embedding' }));
    await user.click(screen.getByRole('button', { name: /import selected/i }));
    expect(imp()).toHaveBeenLastCalledWith('c1', ['a'], true, 'embedding');
  });

  it('a kind refused by the service shows the translated message', async () => {
    imp().mockRejectedValue(Object.assign(new Error('raw'), { status: 400, code: 'kind_conflict' }));
    const user = userEvent.setup();
    renderImport();
    await user.click(await screen.findByLabelText('Select a'));
    await user.click(screen.getByRole('button', { name: /import selected/i }));
    await screen.findByText(/Import failed/);
    expect(screen.queryByText(/raw/)).toBeNull();
  });

  it('a viewer sees no "Import as" and no import', async () => {
    canMock.mockImplementation((p: string) => p === 'model:read');
    renderImport();
    await screen.findByText('Import into Main');
    expect(screen.queryByText('Import as')).toBeNull();
    expect(screen.queryByLabelText('Select a')).toBeNull();
  });

  it('"Enable right away" off imports the models disabled', async () => {
    imp().mockResolvedValue({ added: ['Main/a'], skipped: [] });
    const user = userEvent.setup();
    renderImport();
    await user.click(await screen.findByLabelText('Select a'));
    await user.click(screen.getByRole('switch', { name: 'Enable right away' }));
    await user.click(screen.getByRole('button', { name: /import selected/i }));
    expect(imp()).toHaveBeenCalledWith('c1', ['a'], false, undefined);
  });

  it('select-page takes only the rows that are not on the connection yet', async () => {
    const user = userEvent.setup();
    renderImport();
    await user.click(await screen.findByLabelText('Select the models of this page'));
    expect(screen.getByText('2 selected')).toBeTruthy();
  });

  it('shows skipped models and the error of a failed import', async () => {
    imp().mockResolvedValueOnce({ added: [], skipped: [{ upstreamModelId: 'a', reason: 'id_taken' }] });
    const user = userEvent.setup();
    renderImport();
    await user.click(await screen.findByLabelText('Select a'));
    await user.click(screen.getByRole('button', { name: /import selected/i }));
    expect(await screen.findByText(/No model imported\. Skipped: a \(id already used\)/)).toBeTruthy();
    imp().mockRejectedValueOnce(new Error('boom'));
    await user.click(screen.getByLabelText('Select b'));
    await user.click(screen.getByRole('button', { name: /import selected/i }));
    expect(await screen.findByText('Import failed: boom')).toBeTruthy();
  });

  it('a provider without catalog shows the service error, no table', async () => {
    mockConnCatalog.mockRejectedValue(new Error('The catalog has no models for provider "custom"'));
    renderImport();
    expect(await screen.findByText(/catalog has no models/)).toBeTruthy();
    expect(screen.queryByLabelText('Select a')).toBeNull();
  });

  it.each([['model:write'], ['connections:manage']])('without %s there are no checkboxes and the reason is shown', async (missing) => {
    canMock.mockImplementation(p => p !== missing);
    renderImport();
    await screen.findByText('Import into Main');
    expect(screen.queryByLabelText('Select a')).toBeNull();
    expect(screen.getByText(/Read-only: importing needs/)).toBeTruthy();
    expect(screen.queryByText('Add')).toBeNull();
  });
});

describe('ModelDiscoveryPage — import mode with a revoked authorization', () => {
  it('keeps the connection name in the title and links to authorize again', async () => {
    vi.mocked(getConnectionCatalog).mockRejectedValue(Object.assign(new Error('Authorization expired'), { code: 'authorization_expired' }));
    vi.mocked(getConnections).mockResolvedValue([{ id: 'c1', label: 'Copilot work', providerId: 'github-copilot' }] as never);
    renderPage('/dashboard/models/discover?connection=c1');
    expect(await screen.findByRole('heading', { name: /Copilot work/ })).toBeTruthy();
    expect(screen.getByText(/Authorization expired/)).toBeTruthy();
    expect(screen.getByRole('link', { name: /Re-authorize with GitHub/ }).getAttribute('href')).toBe('/dashboard/connections/c1/edit');
  });

  it('offers no link for other failures', async () => {
    vi.mocked(getConnectionCatalog).mockRejectedValue(new Error('boom'));
    vi.mocked(getConnections).mockResolvedValue([]);
    renderPage('/dashboard/models/discover?connection=c1');
    expect(await screen.findByText(/boom/)).toBeTruthy();
    expect(screen.queryByRole('link', { name: /Re-authorize/ })).toBeNull();
  });
});
