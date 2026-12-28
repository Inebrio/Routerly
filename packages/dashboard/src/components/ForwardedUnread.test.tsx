import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { CallsList, type CallsListProps } from './CallsList';
import { UsageRequestDrawer } from './UsageRequestDrawer';
import { RequestSection } from './CallDetailSections';
import { TraceEntryRenderer } from './TraceEntryRenderer';

const can = vi.fn(() => true);
vi.mock('../AuthContext', () => ({ useAuth: () => ({ can }) }));
vi.mock('../api', () => ({ getTimeline: vi.fn(), streamTraces: vi.fn(), getTimelineGroup: vi.fn() }));
vi.mock('./DateRangePicker', () => ({ RECENT_PRESETS: [] }));
import { getTimeline, getTimelineGroup, streamTraces } from '../api';

const LABEL = 'Not checked by Security';
const PATH_WORDS = 'The checks cannot read this path, so neither the request nor the response was read.';

/** A call with no usage record, as `POST /v1/files` is: one activity event with its trace. */
const unreadGroup = {
  id: 'a1', startedAt: '2024-06-02T10:00:00Z', endedAt: '2024-06-02T10:00:00Z', durationMs: 5, outcome: 'success',
  attempts: 0, fallback: false, correlated: false, cost: null, subscriptionCalls: 0, subscriptionOnly: false,
  events: [{
    id: 'a1', timestamp: '2024-06-02T10:00:00Z', kind: 'proxy', name: 'POST /v1/files', outcome: 'success', durationMs: 5, cost: null,
    forwardedUnread: 'path_not_supported',
    trace: [{ panel: 'request', phase: 'passthrough', message: 'passthrough:forwarded-unread', details: { reason: 'path_not_supported', method: 'POST', path: '/v1/files' } }],
  }],
  summary: {
    calls: 1, succeeded: 1, failed: 0, blocked: 0, models: [], unpricedCalls: 0, subscriptionCalls: 0, subscriptionOnly: false,
    tokens: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, unknownTokenCalls: 0 },
  },
};
const checkedGroup = { ...unreadGroup, id: 'a2', events: [{ ...unreadGroup.events[0], id: 'a2', forwardedUnread: undefined }] };
const listProps: CallsListProps = {
  dateRange: { from: '2024-06-01', to: '2024-06-30', label: 'This month' }, routerIds: [], tokenIds: [], sessionId: '', endUserId: '',
  modelIds: [], requestType: 'all', tag: '', kind: 'all', outcome: 'all', routerNames: {}, live: false, refreshKey: 0,
};

beforeEach(() => {
  can.mockReturnValue(true);
  vi.mocked(getTimeline).mockReset();
  vi.mocked(getTimelineGroup).mockReset();
  vi.mocked(streamTraces).mockResolvedValue(() => {});
});

describe('forwarded unread in the dashboard (RLY-703)', () => {
  it('marks the row with the label and the reason, and offers Details only where something left unread', async () => {
    vi.mocked(getTimeline).mockResolvedValue({
      groups: [unreadGroup, checkedGroup], inFlight: [],
      totals: { groups: 2, events: 2, cost: null, eventsByKind: {} },
      pagination: { page: 1, pageSize: 25, totalRecords: 2, totalPages: 1 },
    } as never);
    render(<MemoryRouter><CallsList {...listProps} /></MemoryRouter>);
    const [unread, checked] = await screen.findAllByTestId('timeline-group');
    expect(within(unread!).getByTestId('forwarded-unread-badge').textContent).toBe(LABEL);
    expect(within(unread!).getByTestId('event-forwarded-unread').textContent).toBe(PATH_WORDS);
    expect(within(unread!).getByTestId('group-detail')).toBeTruthy();
    expect(within(checked!).queryByTestId('forwarded-unread-badge')).toBeNull();
    expect(within(checked!).queryByTestId('group-detail')).toBeNull();
  });

  it('shows the trace of a call with no record in the request panel, without token and cost cards', async () => {
    vi.mocked(getTimelineGroup).mockResolvedValue(unreadGroup as never);
    render(<MemoryRouter><UsageRequestDrawer id="a1" onClose={() => {}} /></MemoryRouter>);
    const trace = await screen.findByTestId('event-trace');
    expect(trace.textContent).toContain('Forwarded without checks');
    expect(trace.textContent).toContain('POST /v1/files');
    expect(screen.getByTestId('request-calls')).toBeTruthy();
    expect(screen.queryByTestId('request-cost')).toBeNull();
    expect(screen.queryByText('Tokens')).toBeNull();
  });

  it('asks nothing for a user without report:read', () => {
    can.mockReturnValue(false);
    render(<MemoryRouter><UsageRequestDrawer id="a1" onClose={() => {}} /></MemoryRouter>);
    expect(screen.getByTestId('request-no-permission')).toBeTruthy();
    expect(getTimelineGroup).not.toHaveBeenCalled();
  });

  it('says it in the call detail, also when the request was not recorded, and nothing otherwise', () => {
    const { rerender } = render(<RequestSection s={{ response: { forwardedUnread: 'token_input' } } as never} />);
    const box = screen.getByTestId('request-forwarded-unread');
    expect(box.textContent).toContain(LABEL);
    expect(box.textContent).toContain('numeric tokens');
    rerender(<RequestSection s={{ response: {} } as never} />);
    expect(screen.queryByTestId('request-forwarded-unread')).toBeNull();
  });

  it('says the other entries of the forwarded lane in words, with no raw keys', () => {
    const entry = (message: string, details: Record<string, unknown>) => <TraceEntryRenderer entry={{ panel: 'request', message, details }} />;
    const { container } = render(<>
      {entry('passthrough:request', { method: 'POST', path: '/v1/files' })}
      {entry('passthrough:upstream', { status: 200, durationMs: 1297, modelId: 'openai/m', stream: false, lane: 'connection' })}
      {entry('passthrough:outcome', { outcome: 'blocked', modelId: 'openai/m', blockedBy: 'security_unreadable_format', lane: 'connection' })}
      {entry('passthrough:unreadable', { reason: 'body_empty', method: 'POST', path: '/v1/embeddings' })}
    </>);
    const text = container.textContent!;
    for (const words of ['Forwarded request', 'POST /v1/files', 'Provider response', 'Key and address of', 'openai/m', '1297 ms', 'Blocked',
      'Security checks: unreadable format', 'The request body is empty.', 'POST /v1/embeddings']) {
      expect(text).toContain(words);
    }
    for (const raw of ['passthrough:', 'durationMs', 'modelId', 'blockedBy', 'security_unreadable_format', 'body_empty']) {
      expect(text).not.toContain(raw);
    }
  });

  it('keeps family, stream and model on the slug lane, which uses the key of the client', () => {
    // The details `router-passthrough.ts` emits: no `lane`, the model is the one the client asked for.
    const entry = (message: string, details: Record<string, unknown>) => <TraceEntryRenderer entry={{ panel: 'passthrough', message, details }} />;
    const { container } = render(<>
      {entry('passthrough:request', { method: 'POST', path: '/v1/messages', family: 'anthropic' })}
      {entry('passthrough:upstream', { status: 200, durationMs: 12, modelId: 'claude-x', stream: true })}
      {entry('passthrough:outcome', { outcome: 'success', modelId: 'claude-y' })}
    </>);
    const text = container.textContent!;
    for (const words of ['POST /v1/messages', 'API format', 'anthropic', 'Stream', 'yes', 'Model', 'claude-x', 'claude-y']) {
      expect(text).toContain(words);
    }
    for (const wrong of ['Key and address of', 'modelId', 'family']) expect(text).not.toContain(wrong);
  });

  it('shows the code of a reason it has no words for', () => {
    render(<TraceEntryRenderer entry={{ panel: 'request', message: 'passthrough:forwarded-unread', details: { reason: 'newer_reason', method: 'POST', path: '/v1/x' } }} />);
    expect(screen.getByText('newer_reason')).toBeTruthy();
    expect(screen.queryByText('passthrough:forwarded-unread')).toBeNull();
  });
});
