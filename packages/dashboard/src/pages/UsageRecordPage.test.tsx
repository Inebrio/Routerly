import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { UsageRecordPage } from './UsageRecordPage';
import { UsageCallDrawer } from '../components/UsageCallBody';

vi.mock('../api', () => ({
  getUsageRecord: vi.fn(),
  getRouters: vi.fn(),
  getExperiments: vi.fn(),
  getTrace: vi.fn(),
  getTimelineGroup: vi.fn(),
  streamTraces: vi.fn(async () => () => {}),
}));

let denied: string[] = [];
vi.mock('../AuthContext', () => ({ useAuth: () => ({ can: (p: string) => !denied.includes(p) }) }));

vi.mock('../components/TraceEntryRenderer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../components/TraceEntryRenderer')>()),
  TraceEntryRenderer: ({ entry }: { entry: { message: string } }) => <div data-testid="trace-entry">{entry.message}</div>,
}));

import { getUsageRecord, getRouters, getExperiments, getTrace, getTimelineGroup } from '../api';
const mockGetRecord = vi.mocked(getUsageRecord as (id: string) => Promise<unknown>);
const mockGetRouters = vi.mocked(getRouters as () => Promise<unknown>);
const mockGetTrace = vi.mocked(getTrace as (id: string) => Promise<unknown>);
const mockGetGroup = vi.mocked(getTimelineGroup as (id: string) => Promise<unknown>);
const http = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });

function makeRecord(overrides: Record<string, unknown> = {}) {
  const rec = {
    id: 'rec-1',
    timestamp: new Date('2024-01-15T10:00:00Z').toISOString(),
    routerId: 'proj-1',
    modelId: 'openai/gpt-4o',
    inputTokens: 100,
    outputTokens: 50,
    cost: 0.00123456,
    latencyMs: 800,
    outcome: 'success',
    ...overrides,
  };
  // The service always returns the summary (ROUT-1103); the served model and the outcome are named there.
  return {
    summary: {
      recordId: rec.id, callType: 'completion',
      decision: { servedModel: rec.modelId, changed: false, reason: 'single_candidate', attempts: 1 },
      response: { outcome: rec.outcome, outputTokens: 50, providerMs: 800, totalMs: 900, tokensPerSec: null, routingMs: null, modelId: rec.modelId },
      cost: { billing: 'pay_per_use', costUsd: 0.00123456, routing: { calls: [], costUsd: null }, requestTotalUsd: 0.00123456, requestTotalExcludes: [], requestTotalCalls: 1 },
    },
    ...rec,
  };
}

/** A record whose summary response carries the given figures (what the service computes). */
function withResponse(response: Record<string, unknown>, over: Record<string, unknown> = {}) {
  const rec = makeRecord(over);
  return { ...rec, summary: { ...rec.summary, response: { ...rec.summary.response, ...response } } };
}

function renderPage(id = 'rec-1') {
  return render(
    <MemoryRouter initialEntries={[`/dashboard/usage/${id}`]}>
      <Routes>
        <Route path="/dashboard/usage/:id" element={<UsageRecordPage />} />
      </Routes>
    </MemoryRouter>
  );
}

beforeEach(() => {
  denied = [];
  mockGetRouters.mockResolvedValue([]);
  vi.mocked(getExperiments).mockResolvedValue([]);
  mockGetTrace.mockRejectedValue(http(404));
  mockGetGroup.mockRejectedValue(http(404));
});

afterEach(() => vi.clearAllMocks());

// ── Loading state ──────────────────────────────────────────────────────────────

describe('UsageRecordPage — loading state', () => {
  it('shows spinner while loading', () => {
    mockGetRecord.mockReturnValue(new Promise(() => {})); // never resolves
    renderPage();
    expect(document.querySelector('.spinner')).toBeTruthy();
    expect(screen.getByText('Call detail')).toBeTruthy();
  });

  it('getRouters error is silently caught (no crash)', async () => {
    mockGetRouters.mockRejectedValue(new Error('routers unavailable'));
    mockGetRecord.mockResolvedValue(makeRecord());
    renderPage();
    await waitFor(() => screen.getByText('openai/gpt-4o'));
    // Page still renders — getRouters error is swallowed by .catch(console.error)
    expect(screen.getByText('Record ID')).toBeTruthy();
  });

  it('skips getUsageRecord when id is absent', async () => {
    // Render on a route that matches but produces no :id param
    render(
      <MemoryRouter initialEntries={['/dashboard/usage/']}>
        <Routes>
          <Route path="/dashboard/usage/" element={<UsageRecordPage />} />
        </Routes>
      </MemoryRouter>
    );
    // loadingRecord stays true (never set to false because !id early-returns)
    // spinner is visible; getUsageRecord is never called
    expect(document.querySelector('.spinner')).toBeTruthy();
    expect(mockGetRecord).not.toHaveBeenCalled();
  });
});

// ── Error / not found state ────────────────────────────────────────────────────

describe('UsageRecordPage — error/not-found state', () => {
  it('shows error message when getUsageRecord rejects with Error', async () => {
    mockGetRecord.mockRejectedValue(new Error('Not found'));
    renderPage();
    await waitFor(() => expect(screen.getByText('Not found')).toBeTruthy());
    expect(screen.getByText('Record not found')).toBeTruthy();
  });

  it('shows error message when getUsageRecord rejects with non-Error', async () => {
    mockGetRecord.mockRejectedValue('network error');
    renderPage();
    await waitFor(() => expect(screen.getByText('Failed to load record')).toBeTruthy());
  });

  it('shows fallback message when record is null after load', async () => {
    // resolves to null → triggers !record branch
    mockGetRecord.mockResolvedValue(null);
    renderPage();
    await waitFor(() => expect(screen.getByText(/could not be loaded/)).toBeTruthy());
  });

  it('Back button navigable in error state', async () => {
    mockGetRecord.mockRejectedValue(new Error('err'));
    renderPage();
    await waitFor(() => screen.getByText('Record not found'));
    const backBtn = screen.getByRole('button', { name: /Back/i });
    expect(backBtn).toBeTruthy();
  });
});

// ── Main record display ────────────────────────────────────────────────────────

describe('UsageRecordPage — main display', () => {
  it('shows Back button and navigates when clicked', async () => {
    mockGetRecord.mockResolvedValue(makeRecord());
    renderPage();
    await waitFor(() => screen.getByText('openai/gpt-4o'));
    const backBtn = screen.getByRole('button', { name: /Back/i });
    // Just verify it's present and clickable without crashing
    await userEvent.click(backBtn);
  });

  it('shows the HTTP status of a failed call, unknown when it has none, and nothing on a success (ROUT-1098)', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ outcome: 'error', errorStatus: 429, errorMessage: 'rate limited' }));
    const { unmount } = renderPage();
    await waitFor(() => expect(screen.getByTestId('record-http-status').textContent).toBe('429'));
    unmount();
    mockGetRecord.mockResolvedValue(makeRecord({ outcome: 'error' }));
    const second = renderPage();
    await waitFor(() => expect(screen.getByTestId('record-http-status').textContent).toMatch(/Unknown|httpStatusUnknown/));
    second.unmount();
    mockGetRecord.mockResolvedValue(makeRecord());
    renderPage();
    await waitFor(() => screen.getByText('openai/gpt-4o'));
    expect(screen.queryByTestId('record-http-status')).toBeNull();
  });

  it('shows n/a instead of 0 tokens when the provider reported none (ROUT-663)', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ inputTokens: 0, outputTokens: 0, tokensUnknown: true, cost: null }));
    renderPage();
    await waitFor(() => screen.getByText('openai/gpt-4o'));
    // The provider's tokens are one fact with its reason, not five "n/a" (ROUT-1298).
    expect(screen.getAllByText('not available: the provider reported no tokens').length).toBe(1);
    expect(screen.queryByText('Input tokens (counted by the provider)')).toBeNull();
    expect(screen.queryByText(/^(Unknown|costUnknown)$/)).toBeNull();
  });

  it('shows the input tokens read from the prompt cache (ROUT-998, ROUT-1135)', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ inputTokens: 9885, cachedInputTokens: 7330, outputTokens: 120 }));
    renderPage();
    await waitFor(() => screen.getByText('openai/gpt-4o'));
    const label = screen.getByText(/^(Cache read tokens|usage\.record\.fields\.cacheRead)$/);
    expect(label.parentElement?.textContent).toContain((7330).toLocaleString());
  });

  it('shows 0 cache reads when the provider reported 0, "not reported" when it reported nothing (ROUT-1135)', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ cachedInputTokens: 0 }));
    renderPage();
    await waitFor(() => screen.getByText('openai/gpt-4o'));
    const read = screen.getByText(/^(Cache read tokens|usage\.record\.fields\.cacheRead)$/);
    expect(read.parentElement?.textContent).toContain('0');
    const write = screen.getByText(/^(Cache write tokens|usage\.record\.fields\.cacheWrite)$/);
    expect(write.parentElement?.textContent).toContain('not reported by the provider');
  });

  it('shows router name when router matches routerId', async () => {
    mockGetRouters.mockResolvedValue([{ id: 'proj-1', name: 'My Router' }]);
    mockGetRecord.mockResolvedValue(makeRecord());
    renderPage();
    await waitFor(() => expect(screen.getByText('My Router')).toBeTruthy());
  });

  it('shows raw routerId when router not found', async () => {
    mockGetRouters.mockResolvedValue([{ id: 'other-proj', name: 'Other' }]);
    mockGetRecord.mockResolvedValue(makeRecord());
    renderPage();
    await waitFor(() => screen.getByText('openai/gpt-4o'));
    expect(screen.getByText('proj-1')).toBeTruthy();
  });

  it('names the router token the call came in on', async () => {
    mockGetRouters.mockResolvedValue([{
      id: 'proj-1', name: 'My Router',
      tokens: [{ id: 'tok-1', tokenSnippet: 'sk-rt-aaa', createdAt: '2026-01-01T00:00:00Z', labels: ['ci'] }],
    }]);
    mockGetRecord.mockResolvedValue(makeRecord({ tokenId: 'tok-1' }));
    renderPage();
    await waitFor(() => expect(screen.getByText('Token')).toBeTruthy());
    expect(screen.getByText('ci')).toBeTruthy();
  });

  it('names an experiment token with experiments:read, and asks for nothing without it (ROUT-1305)', async () => {
    vi.mocked(getExperiments).mockResolvedValue([{ id: 'ex1', name: 'Prompt test', variants: [], tokens: [{ id: 'xt1', tokenSnippet: 'sk-rt-xxx', createdAt: '2026-01-01T00:00:00Z', labels: ['exp-label'] }] }] as never);
    mockGetRecord.mockResolvedValue(makeRecord({ tokenId: 'xt1', experimentId: 'ex1' }));
    const first = renderPage();
    await waitFor(() => expect(screen.getByText('exp-label')).toBeTruthy());
    first.unmount();
    vi.mocked(getExperiments).mockClear();
    denied = ['experiments:read'];
    renderPage();
    await waitFor(() => expect(screen.getByText('xt1')).toBeTruthy());
    expect(getExperiments).not.toHaveBeenCalled();
  });

  it('falls back to the token id when the token is gone', async () => {
    mockGetRouters.mockResolvedValue([{ id: 'proj-1', name: 'My Router', tokens: [] }]);
    mockGetRecord.mockResolvedValue(makeRecord({ tokenId: 'tok-revoked' }));
    renderPage();
    await waitFor(() => expect(screen.getByText('tok-revoked')).toBeTruthy());
  });

  it('hides the Token field on a record written before tokens were tracked', async () => {
    mockGetRecord.mockResolvedValue(makeRecord());
    renderPage();
    await waitFor(() => screen.getByText('openai/gpt-4o'));
    expect(screen.queryByText('Token')).toBeNull();
  });

  it('shows TTFT when present', async () => {
    mockGetRecord.mockResolvedValue(withResponse({ ttftMs: 42 }));
    renderPage();
    await waitFor(() => expect(screen.getByText('42ms')).toBeTruthy());
  });

  it('shows the reason when TTFT is absent, never a dash', async () => {
    mockGetRecord.mockResolvedValue(withResponse({ ttftUnavailable: 'not_streamed', tokensPerSecUnavailable: 'not_streamed' }));
    renderPage();
    await waitFor(() => screen.getByText('openai/gpt-4o'));
    expect(screen.getAllByText('not available: response not streamed').length).toBe(2);
    expect(screen.queryByText('—')).toBeNull();
  });

  it('shows tokensPerSec when present', async () => {
    mockGetRecord.mockResolvedValue(withResponse({ tokensPerSec: 99 }));
    renderPage();
    await waitFor(() => expect(screen.getByText('99 tok/s')).toBeTruthy());
  });

  it('shows callType router when callType is routing', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ callType: 'routing' }));
    renderPage();
    await waitFor(() => expect(screen.getByText('router')).toBeTruthy());
  });

  it('a routing call names what it decided for next to the caller (ROUT-1000)', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ callType: 'routing', purpose: 'call-config' }));
    renderPage();
    await waitFor(() => expect(screen.getByTestId('record-routing-purpose').textContent).toBe('Call configuration'));
  });

  it('no purpose label on a routing record written before it existed', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ callType: 'routing' }));
    renderPage();
    await waitFor(() => expect(screen.getByText('router')).toBeTruthy());
    expect(screen.queryByTestId('record-routing-purpose')).toBeNull();
  });

  it('shows callType completion when callType is completion', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ callType: 'completion' }));
    renderPage();
    await waitFor(() => expect(screen.getByText('completion')).toBeTruthy());
  });

  it('defaults callType to completion when absent', async () => {
    mockGetRecord.mockResolvedValue(makeRecord());
    renderPage();
    await waitFor(() => expect(screen.getByText('completion')).toBeTruthy());
  });

  it('shows the request type', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ requestType: 'audio' }));
    renderPage();
    await waitFor(() => expect(screen.getByText('Audio')).toBeTruthy());
  });

  it('defaults the request type to Chat when absent', async () => {
    mockGetRecord.mockResolvedValue(makeRecord());
    renderPage();
    await waitFor(() => expect(screen.getByText('Chat')).toBeTruthy());
  });

  it('shows errorMessage box when present', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ errorMessage: 'upstream timeout' }));
    renderPage();
    await waitFor(() => expect(screen.getByText('upstream timeout')).toBeTruthy());
    expect(screen.getByText('Error message')).toBeTruthy();
  });

  it('no errorMessage box when absent', async () => {
    mockGetRecord.mockResolvedValue(makeRecord());
    renderPage();
    await waitFor(() => screen.getByText('openai/gpt-4o'));
    expect(screen.queryByText('Error message')).toBeNull();
  });
});

// ── Trace log ─────────────────────────────────────────────────────────────────

describe('UsageRecordPage — trace log', () => {
  it('shows "No trace available" when trace is absent', async () => {
    mockGetRecord.mockResolvedValue(makeRecord());
    renderPage();
    await waitFor(() => expect(screen.getByText(/No trace available/)).toBeTruthy());
  });

  it('shows "No trace available" when trace is empty array', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ trace: [] }));
    renderPage();
    await waitFor(() => expect(screen.getByText(/No trace available/)).toBeTruthy());
  });

  it('shows trace event count (plural)', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ trace: [
      { message: 'request', panel: 'request' },
      { message: 'response', panel: 'response' },
    ]}));
    renderPage();
    await waitFor(() => expect(screen.getByText('2 events')).toBeTruthy());
  });

  it('shows trace event count (singular)', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ trace: [
      { message: 'request', panel: 'request' },
    ]}));
    renderPage();
    await waitFor(() => expect(screen.getByText('1 event')).toBeTruthy());
  });

  it('renders TracePanel when trace has entries', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ trace: [
      { message: 'model:prompt', panel: 'request' },
    ]}));
    renderPage();
    await waitFor(() => expect(screen.getByTestId('trace-entry')).toBeTruthy());
  });

  it('keeps router:recap in the log, inside its own panel', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ trace: [
      { message: 'router:recap', panel: 'router-response' },
    ]}));
    renderPage();
    await waitFor(() => expect(screen.getByText('Router response')).toBeTruthy());
    // One entry, rendered once: there is no separate recap card duplicating it
    expect(screen.getAllByTestId('trace-entry').length).toBe(1);
  });
});

// ── TracePanel rendering ───────────────────────────────────────────────────────

describe('UsageRecordPage — TracePanel', () => {
  it('renders entries grouped by panel', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ trace: [
      { message: 'msg1', panel: 'request' },
      { message: 'msg2', panel: 'response' },
      { message: 'router:recap', panel: 'router-response' },
    ]}));
    renderPage();
    await waitFor(() => {
      expect(screen.getAllByTestId('trace-entry').length).toBe(3);
    });
  });

  it('keeps the recap counters in the Optimizations section, above the log', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ trace: [
      { message: 'trace:recap', panel: 'response', details: {
        outcome: 'blocked', model: 'openai/gpt-4o', provider: 'openai', attempts: 2,
        durationMs: 1200, costUsd: 0.002, tokens: { input: 100, output: 50 },
        guardrails: { rules: 3, triggered: 1, skipped: 1, blockedBy: 'no-secrets' },
      } },
      { message: 'msg1', panel: 'request' },
    ]}));
    renderPage();
    // The counters of the old summary strip live in the Optimizations section (ROUT-1298)
    await waitFor(() => expect(screen.getByText('no-secrets')).toBeTruthy());
    expect(screen.getByTestId('call-optimizations')).toBeTruthy();
    // The recap itself never appears in the log below
    expect(screen.getAllByTestId('trace-entry').length).toBe(1);
  });

  it('drops trace:recap from the log — the summary card shows it', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ trace: [
      { message: 'trace:recap', panel: 'response', details: { outcome: 'ok' } },
    ]}));
    renderPage();
    // The header still counts the stored entry, the log itself renders nothing
    await waitFor(() => expect(screen.getByText('1 event')).toBeTruthy());
    expect(screen.queryByTestId('trace-entry')).toBeNull();
  });

  it('renders router-request panel entries', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ trace: [
      { message: 'router-req', panel: 'router-request' },
    ]}));
    renderPage();
    await waitFor(() => {
      expect(screen.getByText('Router request')).toBeTruthy();
      expect(screen.getByText('router-req')).toBeTruthy();
    });
  });

  it('renders router-response panel entries', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ trace: [
      { message: 'router-res', panel: 'router-response' },
    ]}));
    renderPage();
    await waitFor(() => {
      expect(screen.getByText('Router response')).toBeTruthy();
    });
  });

  it('renders all four known panels', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ trace: [
      { message: 'rr-msg', panel: 'router-request' },
      { message: 'rrsp-msg', panel: 'router-response' },
      { message: 'req-msg', panel: 'request' },
      { message: 'res-msg', panel: 'response' },
    ]}));
    renderPage();
    await waitFor(() => {
      expect(screen.getByText('Router request')).toBeTruthy();
      expect(screen.getByText('Router response')).toBeTruthy();
      expect(screen.getByText('Model request')).toBeTruthy();
      expect(screen.getByText('Model response')).toBeTruthy();
    });
  });
});

describe('UsageRecordPage — phase deep dive', () => {
  const phaseTrace = [
    { message: 'pii:scrubbed', panel: 'request', phase: 'request.preprocess', module: 'pii', at: 1000 },
    { message: 'router:selected', panel: 'router-response', phase: 'routing.execute', module: 'router', at: 1040 },
    { message: 'model:success', panel: 'response', phase: 'routing.execute', module: 'model', at: 1300 },
  ];

  it('groups entries by pipeline phase, with modules and elapsed time', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ trace: phaseTrace }));
    renderPage();
    await waitFor(() => expect(screen.getByText('Request · Preprocess')).toBeTruthy());
    expect(screen.getByText('Routing · Execute')).toBeTruthy();
    expect(screen.getByText('pii')).toBeTruthy();
    expect(screen.getByText('1 event')).toBeTruthy();
    expect(screen.getByText('2 events · 260 ms')).toBeTruthy();
    expect(screen.getByText('+40 ms')).toBeTruthy();
    // Panel grouping is not used when the entries carry a phase
    expect(screen.queryByText('Model request')).toBeNull();
  });

  it('never folds a phase: the header is plain text and every entry stays visible (ROUT-855)', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ trace: phaseTrace }));
    renderPage();
    await waitFor(() => expect(screen.getByText('pii:scrubbed')).toBeTruthy());
    expect(screen.getByText('Request · Preprocess').closest('button')).toBeNull();
    expect(document.querySelector('[aria-expanded]')).toBeNull();
    expect(screen.getByText('router:selected')).toBeTruthy();
  });
});

// ── Guardrail/PII fields ───────────────────────────────────────────────────────

describe('UsageRecordPage — guardrail/PII fields', () => {
  it('shows guardrailTriggered when present', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ guardrailTriggered: 'no-profanity' }));
    renderPage();
    await waitFor(() => expect(screen.getByText('no-profanity')).toBeTruthy());
    expect(screen.getByText('Guardrail triggered')).toBeTruthy();
  });

  it('does NOT show guardrailTriggered when absent', async () => {
    mockGetRecord.mockResolvedValue(makeRecord());
    renderPage();
    await waitFor(() => screen.getByText('openai/gpt-4o'));
    expect(screen.queryByText('Guardrail triggered')).toBeNull();
  });

  it('shows blockedBy when present', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ outcome: 'blocked', blockedBy: 'topic-restrict' }));
    renderPage();
    await waitFor(() => expect(screen.getByText('topic-restrict')).toBeTruthy());
    expect(screen.getByText('Blocked by')).toBeTruthy();
  });

  it('names the rule in guardrailTriggered and blockedBy like the trace does', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ outcome: 'blocked', guardrailTriggered: 'injection:jailbreak', blockedBy: 'regex:\\bIBAN\\b; topic:score=0.90' }));
    renderPage();
    await waitFor(() => expect(screen.getByText('Regex: \\bIBAN\\b; Topic: score=0.90')).toBeTruthy());
    expect(screen.getByText('Prompt injection: jailbreak')).toBeTruthy();
  });

  it('does NOT show blockedBy when absent', async () => {
    mockGetRecord.mockResolvedValue(makeRecord());
    renderPage();
    await waitFor(() => screen.getByText('openai/gpt-4o'));
    expect(screen.queryByText('Blocked by')).toBeNull();
  });

  it('shows piiRedacted list when present', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ piiRedacted: ['EMAIL', 'PHONE'] }));
    renderPage();
    await waitFor(() => expect(screen.getByText('Email address, Phone number')).toBeTruthy());
    expect(screen.getByText('PII redacted')).toBeTruthy();
  });

  it('does NOT show piiRedacted when absent', async () => {
    mockGetRecord.mockResolvedValue(makeRecord());
    renderPage();
    await waitFor(() => screen.getByText('openai/gpt-4o'));
    expect(screen.queryByText('PII redacted')).toBeNull();
  });

  it('does NOT show piiRedacted when empty array', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ piiRedacted: [] }));
    renderPage();
    await waitFor(() => screen.getByText('openai/gpt-4o'));
    expect(screen.queryByText('PII redacted')).toBeNull();
  });
});

// ── Outcome badge ──────────────────────────────────────────────────────────────

describe('UsageRecordPage — outcome badge', () => {
  it('success outcome gets badge-success class', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ outcome: 'success' }));
    renderPage();
    await waitFor(() => {
      const badge = document.querySelector('.badge-success');
      expect(badge).toBeTruthy();
    });
  });

  it('blocked outcome gets badge-warning class (not badge-error)', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ outcome: 'blocked' }));
    renderPage();
    await waitFor(() => {
      const badge = document.querySelector('.badge-warning');
      expect(badge).toBeTruthy();
      expect(document.querySelector('.badge-error')).toBeNull();
    });
  });

  it('error outcome gets badge-error class', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ outcome: 'error' }));
    renderPage();
    await waitFor(() => {
      const badge = document.querySelector('.badge-error');
      expect(badge).toBeTruthy();
    });
  });

  it('shows session, end user and tags when present', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ sessionId: 'sess-42', endUserId: 'user-7', tags: { team: 'a', env: 'prod' } }));
    renderPage();
    await waitFor(() => expect(screen.getByText('sess-42')).toBeTruthy());
    expect(screen.getByText('user-7')).toBeTruthy();
    expect(screen.getByText('team: a, env: prod')).toBeTruthy();
  });

  it('does NOT show session, end user and tags when absent', async () => {
    mockGetRecord.mockResolvedValue(makeRecord());
    renderPage();
    await waitFor(() => screen.getByText('openai/gpt-4o'));
    expect(screen.queryByText('Session ID')).toBeNull();
    expect(screen.queryByText('End user')).toBeNull();
    expect(screen.queryByText('Tags')).toBeNull();
  });
});

describe('UsageRecordPage — compactor block', () => {
  beforeEach(() => { mockGetRouters.mockResolvedValue([]); });

  it('renders outcome, window, tokens, steps and summary when record.compactor is present', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({
      compactor: {
        modelId: 'openai/gpt-4o', contextWindow: 8000, target: 6400, tokensBefore: 9000, tokensAfter: 5000, outcome: 'compacted',
        steps: [{ id: 'dedupe', outcome: 'applied', tokensBefore: 9000, tokensAfter: 5000 }, { id: 'condense', outcome: 'noop', tokensBefore: 5000, tokensAfter: 5000 }],
        summary: { modelId: 'openai/mini', costUsd: 0.0002, cached: false, inputTokens: 10, outputTokens: 5 },
      },
    }));
    renderPage();
    await waitFor(() => screen.getByTestId('compactor-block'));
    // ROUT-1071: outcomes and policy names in words; an id with no catalog entry reads as it is.
    expect(screen.getByText('Compacted')).toBeTruthy();
    expect(screen.getByText('Applied')).toBeTruthy();
    expect(screen.getByText('No change')).toBeTruthy();
    expect(screen.getByText('Condense')).toBeTruthy();
    expect(screen.getByText('8,000')).toBeTruthy();
    expect(screen.getAllByText('9,000 → 5,000').length).toBe(2);
    expect(screen.getByText('dedupe')).toBeTruthy();
    expect(screen.getByText('openai/mini')).toBeTruthy();
  });

  it('says that the compaction rewrote the provider prompt cache (ROUT-1069)', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({
      compactor: { modelId: 'm', contextWindow: 100, target: 40, tokensBefore: 95, tokensAfter: 30, outcome: 'compacted', steps: [], promptCache: 'protected', cacheRewrite: true },
    }));
    renderPage();
    await waitFor(() => screen.getByTestId('compactor-block'));
    const block = screen.getByTestId('compactor-block');
    expect(block.textContent).toContain('Prompt cache');
    expect(block.textContent).toContain('Prefix kept');
    expect(block.textContent).toContain('Cache rewrite');
  });

  it('says nothing about prompt cache on a model without one', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({
      compactor: { modelId: 'm', contextWindow: 100, target: 40, tokensBefore: 95, tokensAfter: 30, outcome: 'compacted', steps: [] },
    }));
    renderPage();
    await waitFor(() => screen.getByTestId('compactor-block'));
    expect(screen.getByTestId('compactor-block').textContent).not.toContain('Cache rewrite');
    expect(screen.getByTestId('compactor-block').textContent).not.toContain('Prompt cache');
  });

  it('shows the no-steps line and hides summary fields when there are none', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({
      compactor: { modelId: 'm', contextWindow: 100, target: 80, tokensBefore: 10, tokensAfter: 10, outcome: 'fits', steps: [] },
    }));
    renderPage();
    await waitFor(() => screen.getByTestId('compactor-block'));
    expect(screen.getByText('No compaction step ran.')).toBeTruthy();
    expect(screen.queryByText('Summary model')).toBeNull();
  });

  it('is hidden when the record has no compactor', async () => {
    mockGetRecord.mockResolvedValue(makeRecord());
    renderPage();
    await waitFor(() => screen.getByText('openai/gpt-4o'));
    expect(screen.queryByTestId('compactor-block')).toBeNull();
  });
});

// ── ROUT-855: one page for a finished call and for a request still being served ───

describe('UsageRecordPage — resolution of the id', () => {
  const group = (events: unknown[]) => ({ id: 't1', events });

  it('a call id costs one request: no trace or timeline lookup', async () => {
    mockGetRecord.mockResolvedValue(makeRecord());
    renderPage();
    await waitFor(() => screen.getByText('openai/gpt-4o'));
    expect(mockGetTrace).not.toHaveBeenCalled();
    expect(mockGetGroup).not.toHaveBeenCalled();
  });

  it('an open trace shows the live request, even when a failed attempt already has a record', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ id: 'rec-failed', traceId: 't1', outcome: 'error' }));
    mockGetTrace.mockResolvedValue({ open: true, trace: [{ message: 'model:request', panel: 'request', phase: 'upstream.execute' }] });
    renderPage('t1');
    await waitFor(() => screen.getByTestId('live-request'));
    expect(screen.getByTestId('inflight-badge').textContent).toBe('In progress');
    expect(screen.getByText('model:request')).toBeTruthy();
    expect(screen.queryByText('Record ID')).toBeNull();
  });

  it('an open trace without steps says so', async () => {
    mockGetRecord.mockRejectedValue(http(404));
    mockGetTrace.mockResolvedValue({ open: true, trace: [] });
    renderPage('t1');
    await waitFor(() => expect(screen.getByText('No steps recorded yet.')).toBeTruthy());
  });

  it('a closed trace goes to the final call of the request', async () => {
    mockGetRecord.mockImplementation(async (id: string) => {
      if (id === 'rec-2') return makeRecord({ id: 'rec-2', modelId: 'anthropic/claude' });
      throw http(404);
    });
    mockGetTrace.mockResolvedValue({ open: false, trace: [] });
    mockGetGroup.mockResolvedValue(group([{ id: 'a', recordId: 'rec-1' }, { id: 'b', recordId: 'rec-2', final: true }, { id: 'c', recordId: 'rec-3' }]));
    renderPage('t1');
    await waitFor(() => screen.getByText('anthropic/claude'));
  });

  it('with no final call it goes to the last one that has a record', async () => {
    mockGetRecord.mockImplementation(async (id: string) => {
      if (id === 'rec-9') return makeRecord({ id: 'rec-9', modelId: 'last/model' });
      throw http(404);
    });
    mockGetGroup.mockResolvedValue(group([{ id: 'a', recordId: 'rec-1' }, { id: 'b', recordId: 'rec-9' }, { id: 'c' }]));
    renderPage('t1');
    await waitFor(() => screen.getByText('last/model'));
  });

  it('a closed trace whose record has not arrived yet keeps showing the steps, then gives up after three polls', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mockGetRecord.mockRejectedValue(http(404));
      mockGetTrace.mockResolvedValue({ open: false, trace: [{ message: 'egress:sent', panel: 'response', phase: 'egress' }] });
      renderPage('t1');
      await waitFor(() => screen.getByTestId('live-request'));
      await vi.advanceTimersByTimeAsync(5000 * 5);
      await waitFor(() => screen.getByTestId('record-missing'));
      expect(screen.getByText(/could not be loaded/)).toBeTruthy();
    } finally { vi.useRealTimers(); }
  });

  it('nothing found at all: not found', async () => {
    mockGetRecord.mockRejectedValue(http(404));
    renderPage('gone');
    await waitFor(() => screen.getByTestId('record-missing'));
  });

  it('a network error is an error with a retry, not "not found"', async () => {
    mockGetRecord.mockRejectedValueOnce(new Error('network down'));
    renderPage();
    await waitFor(() => screen.getByTestId('record-error'));
    expect(screen.getByText('network down')).toBeTruthy();
    mockGetRecord.mockResolvedValue(makeRecord());
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => screen.getByText('openai/gpt-4o'));
  });
});

describe('UsageRecordPage — call configuration combined by the policies (ROUT-841)', () => {
  it('says the values were combined by the policies', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ callConfig: { tier: 'low', source: 'router', applied: { effort: 'medium', maxOutputTokens: 1675 }, valuesCombined: true }, summary: { recordId: 'rec-1', callType: 'completion', decision: { servedModel: 'openai/gpt-4o', changed: false, reason: 'policy', attempts: 1, applied: { effort: 'medium', maxOutputTokens: 1675 } }, response: { outcome: 'success', outputTokens: 50, providerMs: 800, routingMs: null, modelId: 'openai/gpt-4o' }, cost: { billing: 'pay_per_use', costUsd: 0.001, routing: { calls: [], costUsd: null }, requestTotalUsd: 0.001, requestTotalExcludes: [], requestTotalCalls: 1 } } }));
    renderPage();
    expect(await screen.findByTestId('usage-call-config-combined')).toHaveTextContent('values combined from the policies');
    expect(screen.getByText(/Max output tokens 1675/)).toBeTruthy();
  });
  it('tier-only records say nothing about a combination', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ callConfig: { tier: 'low', source: 'router', applied: { effort: 'low' } } }));
    renderPage();
    await screen.findByTestId('call-decision');
    expect(screen.queryByTestId('usage-call-config-combined')).toBeNull();
  });
});

// ── Accessory requests (ROUT-1110) ─────────────────────────────────────────────
describe('UsageRecordPage — accessory request', () => {
  it('shows the kind field on an accessory record', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({ auxiliary: 'title' }));
    renderPage();
    await waitFor(() => expect(screen.getByText('Accessory request')).toBeTruthy());
    expect(screen.getByText('Accessory: Title')).toBeTruthy();
  });

  it('has no such field on work', async () => {
    mockGetRecord.mockResolvedValue(makeRecord());
    renderPage();
    await waitFor(() => expect(screen.getByText('rec-1')).toBeTruthy());
    expect(screen.queryByText('Accessory request')).toBeNull();
  });
});

describe('UsageRecordPage — model change (ROUT-1108)', () => {
  it('shows the previous model, the cached context, the rewritten tokens and the cost of a model change, always visible', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({
      cacheSwitch: { fromModel: 'anthropic/claude', contextTokens: 4000, rewrittenTokens: 3000, cost: 0.0039, reason: 'model_change' },
    }));
    renderPage();
    const block = await screen.findByTestId('cache-switch-block');
    expect(block.textContent).toContain('Cache rewrite after a model change');
    expect(block.textContent).toContain('anthropic/claude');
    expect(block.textContent).toContain('4,000');
    expect(block.textContent).toContain('3,000');
    expect(block.textContent).toContain('$0.0039');
  });

  it('wraps a value between words, breaking inside one only when it does not fit', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({
      cacheSwitch: { fromModel: 'anthropic/claude', contextTokens: 4000, rewrittenTokens: 3000, cost: 0.0039, reason: 'model_change' },
    }));
    renderPage();
    const reason = await screen.findByText(/moved to another model/);
    expect(reason.style.wordBreak).not.toBe('break-all');
    expect(reason.style.overflowWrap).toBe('anywhere');
  });

  it('shows n/a, never 0, for a rewrite whose tokens or cost are unknown', async () => {
    mockGetRecord.mockResolvedValue(makeRecord({
      cacheSwitch: { fromModel: 'openai/gpt-4o', contextTokens: 500, rewrittenTokens: null, cost: null, reason: 'model_change' },
    }));
    renderPage();
    const block = await screen.findByTestId('cache-switch-block');
    expect(block.textContent).toContain('n/a');
    expect(block.textContent).not.toContain('$0.000000');
  });

  it('shows no block for a call that did not switch', async () => {
    mockGetRecord.mockResolvedValue(makeRecord());
    renderPage();
    await waitFor(() => screen.getByText('openai/gpt-4o'));
    expect(screen.queryByTestId('cache-switch-block')).toBeNull();
  });
});

// ── Permissions (ROUT-1104) ────────────────────────────────────────────────────

describe('UsageRecordPage — permissions', () => {
  it('without report:read it shows no data and asks for nothing', async () => {
    denied = ['report:read'];
    renderPage();
    expect(screen.getByTestId('record-no-permission')).toBeTruthy();
    expect(mockGetRecord).not.toHaveBeenCalled();
    expect(mockGetRouters).not.toHaveBeenCalled();
  });

  it('with report:read but no router:read it loads the call and does not ask for routers', async () => {
    denied = ['router:read'];
    mockGetRecord.mockResolvedValue(makeRecord());
    renderPage();
    await waitFor(() => screen.getByText('Record ID'));
    expect(mockGetRouters).not.toHaveBeenCalled();
  });
});

// ── The side panel of the Usage page shows the same call, with the same permissions (ROUT-1298) ──

describe('UsageCallDrawer — same content, same permissions', () => {
  const drawer = () => render(<MemoryRouter><UsageCallDrawer id="rec-1" onClose={() => {}} onRedirect={() => {}} /></MemoryRouter>);

  it('shows the six sections and the trace, all visible', async () => {
    mockGetRecord.mockResolvedValue(makeRecord());
    drawer();
    await screen.findByTestId('call-summary');
    for (const id of ['call-request', 'call-decision', 'call-provider', 'call-optimizations', 'call-cost', 'call-details']) expect(screen.getByTestId(id)).toBeTruthy();
    expect(document.querySelector('details')).toBeNull();
  });

  it('a read-only user (report:read, no router:read) sees the panel and no request fails', async () => {
    denied = ['router:read', 'settings:write', 'router:write'];
    mockGetRecord.mockResolvedValue(makeRecord());
    drawer();
    await screen.findByTestId('call-summary');
    expect(mockGetRouters).not.toHaveBeenCalled();
  });

  it('without report:read the panel says there is no permission and asks for nothing', () => {
    denied = ['report:read'];
    drawer();
    expect(screen.getByTestId('record-no-permission')).toBeTruthy();
    expect(mockGetRecord).not.toHaveBeenCalled();
    expect(mockGetRouters).not.toHaveBeenCalled();
  });

  it('a call that does not exist says so; a network error offers a retry', async () => {
    mockGetRecord.mockRejectedValue(http(404));
    const first = drawer();
    await screen.findByTestId('record-missing');
    first.unmount();
    mockGetRecord.mockRejectedValue(new Error('network down'));
    drawer();
    await screen.findByTestId('record-error');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });
});
