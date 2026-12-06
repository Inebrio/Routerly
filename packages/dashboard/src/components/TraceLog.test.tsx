import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { TraceLog } from './TraceLog';
import type { TraceEntry } from '../api';

describe('TraceLog', () => {
  it('renders nothing when the trace is empty', () => {
    const { container } = render(<TraceLog entries={[]} />);
    expect(container.firstChild).toBeNull();
  });

  it('renders nothing when the only entry is the recap the card already shows', () => {
    const { container } = render(<TraceLog entries={[{ message: 'trace:recap', panel: 'router-response', details: {} }]} />);
    expect(container.firstChild).toBeNull();
  });

  it('groups by phase, in the order the pipeline walked them', () => {
    const entries: TraceEntry[] = [
      { message: 'pii:evaluated', phase: 'request.preprocess', module: 'pii', panel: 'request', details: {}, at: 1000 },
      { message: 'router:result', phase: 'routing.prepare', module: 'router', panel: 'router-response', details: {}, at: 1080 },
      { message: 'model:request', phase: 'routing.execute', module: 'model', panel: 'request', details: {}, at: 1100 },
      { message: 'trace:recap', phase: 'finalize', module: 'trace', panel: 'router-response', details: {}, at: 1200 },
    ];
    render(<TraceLog entries={entries} />);

    // Phase headers are plain text, never a control (ROUT-855), in the order the phases ran.
    expect(screen.queryAllByRole('button')).toHaveLength(0);
    const headers = ['Request · Preprocess', 'Routing · Prepare', 'Routing · Execute'].map(l => screen.getByText(l).parentElement!);
    expect(headers[0]!.compareDocumentPosition(headers[1]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(headers[1]!.compareDocumentPosition(headers[2]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The recap was the only entry of finalize, so that phase has nothing left.
    expect(screen.queryByText('Finalize')).toBeNull();
    // The module that spoke is on the header.
    expect(headers[0]!.textContent).toContain('pii');
    expect(headers[1]!.textContent).toContain('router');
  });

  it('stamps every entry with its offset from the start of the request', () => {
    render(<TraceLog entries={[
      { message: 'model:request', phase: 'routing.execute', module: 'model', panel: 'request', details: {}, at: 1000 },
      { message: 'model:success', phase: 'routing.execute', module: 'model', panel: 'response', details: {}, at: 1083 },
    ]} />);

    expect(screen.getByText('+0 ms')).toBeTruthy();
    expect(screen.getByText('+83 ms')).toBeTruthy();
    // The header carries how long the phase took.
    expect(screen.getByText(/2 events · 83 ms/)).toBeTruthy();
  });

  it('folds every phase when collapsed, and opens the one that is clicked', () => {
    const entries: TraceEntry[] = [
      { message: 'model:request', phase: 'routing.execute', module: 'model', panel: 'request', details: {}, at: 1000 },
    ];
    render(<TraceLog entries={entries} collapsed />);

    expect(screen.queryByText('+0 ms')).toBeNull();
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByText('+0 ms')).toBeTruthy();
  });

  it('falls back to the panel grouping for traces recorded before 0.4.0', () => {
    render(<TraceLog entries={[
      { message: 'router:result', panel: 'router-response', details: {} },
      { message: 'model:request', panel: 'request', details: {} },
    ]} />);

    expect(screen.getByText('Router response')).toBeTruthy();
    expect(screen.getByText('Model request')).toBeTruthy();
    // Panels nobody wrote to are left out.
    expect(screen.queryByText('Router request')).toBeNull();
  });

  it('still shows an entry that belongs to no phase and no known panel', () => {
    render(<TraceLog entries={[
      { message: 'model:request', panel: 'request', details: {} },
      { message: 'guardrail:evaluated', panel: 'something-else', details: { target: 'request', rules: [{ rule: 'regex:secret', outcome: 'passed' }] } },
    ]} />);

    expect(screen.getByText('Model request')).toBeTruthy();
    expect(screen.getByText(/Regex · secret/)).toBeTruthy();
  });

  it('shows what a step changed between two text snapshots (ROUT-439)', () => {
    const snap = (message: string, phase: string, text: string): TraceEntry => ({ message, phase, module: 'content', panel: 'request', details: {}, at: 1, content: { messages: [text] } });
    render(<TraceLog entries={[
      snap('content:received', 'ingress', 'mail a@b.c'),
      snap('content:preprocessed', 'request.preprocess', 'mail [EMAIL]'),
      snap('content:to-provider', 'upstream.prepare', 'mail [EMAIL]'),
    ]} />);
    const changed = screen.getAllByLabelText('Changes from the previous step');
    expect(changed).toHaveLength(1);
    expect(changed[0]!.textContent).toContain('mail a@b.c');
    expect(changed[0]!.textContent).toContain('mail [EMAIL]');
    expect(screen.getByText('No change from the previous step')).toBeTruthy();
  });
});

describe('TraceLog — fallback candidates (ROUT-945)', () => {
  it('compares a candidate snapshot with the last plain snapshot when the previous one came from another candidate', () => {
    const snap = (message: string, phase: string, text: string, router?: { id: string; name: string }): TraceEntry => ({ message, phase, module: 'content', panel: 'request', details: {}, at: 1, content: { messages: [text] }, ...(router ? { router } : {}) });
    render(<TraceLog entries={[
      snap('content:preprocessed', 'request.preprocess', 'mail [EMAIL]'),
      snap('content:to-provider', 'routing.execute', 'mail a@b.c', { id: 'a', name: 'Primary' }),
      snap('content:to-provider', 'routing.execute', 'mail [EMAIL]', { id: 'b', name: 'Fallback' }),
    ]} />);
    // Primary changed the text; Fallback restored the plain one: nothing to show as changed on Fallback.
    const changed = screen.getAllByLabelText('Changes from the previous step');
    expect(changed).toHaveLength(1);
    expect(screen.getByText('No change from the previous step')).toBeTruthy();
  });
});

describe('TraceLog — narrow screens (ROUT-945)', () => {
  it('wraps the phase header and breaks long values', () => {
    const { container } = render(<TraceLog entries={[{ panel: 'router-request', message: 'router:intake', details: {}, phase: 'routing.prepare' }]} />);
    const head = screen.getByText('Routing · Prepare').parentElement!;
    expect(head.style.flexWrap).toBe('wrap');
    expect(container.querySelector<HTMLElement>('[style*="overflow-wrap: anywhere"]')).toBeTruthy();
  });

  it('keeps a minimum width for a guardrail rule name, so badges wrap instead of squeezing it', () => {
    render(<TraceLog entries={[{ panel: 'router-request', message: 'guardrail:evaluated', details: { target: 'request', rules: [{ rule: 'regex', target: 'request', outcome: 'passed', ms: 1 }] }, phase: 'request.preprocess' }]} />);
    const name = screen.getByText('Regex');
    expect(name.style.flex).toBe('1 1 12ch');
    expect(name.parentElement!.style.flexWrap).toBe('wrap');
  });

  it('leaves out the raw AI routing skip / error rows once the verdict lists the attempts, and keeps them in an older trace (ROUT-1120)', () => {
    const raw: TraceEntry[] = [
      { message: 'llm-policy:error', panel: 'router-response', details: { modelId: 'a', error: '429' } },
      { message: 'llm-policy:skip', panel: 'router-response', details: { modelId: 'b', reason: 'no JSON routing answer' } },
    ];
    const verdict: TraceEntry = { message: 'llm-policy:unavailable', panel: 'router-response', details: { attempts: [{ model: 'a', status: 'failed', code: 'upstream_error' }] } };
    const { unmount } = render(<TraceLog entries={[...raw, verdict]} />);
    expect(screen.getByTestId('trace-llm-policy-failed')).toBeTruthy();
    expect(screen.queryByText('llm-policy:error')).toBeNull();
    expect(screen.queryByText('llm-policy:skip')).toBeNull();
    unmount();
    render(<TraceLog entries={raw} />);
    expect(screen.getByText('llm-policy:error')).toBeTruthy();
  });
});
