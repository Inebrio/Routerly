import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import i18n from 'i18next';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TraceSummary } from './TraceSummary';
import type { TraceEntry } from '../api';

const recap = (details: Record<string, unknown>): TraceEntry[] => [
  { panel: 'router-response', message: 'trace:recap', details },
];

describe('TraceSummary', () => {
  it('renders nothing without a recap — a pre-0.4.0 trace has only the log', () => {
    const { container } = render(<TraceSummary trace={[{ panel: 'request', message: 'model:request', details: {} }]} />);
    expect(container.firstChild).toBeNull();
  });

  it('a judge over budget: the block in words, no rule counters (RLY-739)', () => {
    const { container } = render(<TraceSummary trace={recap({ outcome: 'blocked', guardrails: { blockedBy: 'budget' } })} />);
    expect(container.textContent).toContain('Budget exceeded');
    expect(container.textContent).not.toMatch(/Rules|Triggered|Skipped/);
  });

  it('renders nothing when there is no trace at all', () => {
    const { container } = render(<TraceSummary trace={undefined} />);
    expect(container.firstChild).toBeNull();
  });

  it('is the turn itself when collapsible: the detail lives inside the card', () => {
    const { container } = render(
      <TraceSummary trace={recap({ outcome: 'ok', tokens: { input: 1, output: 1 } })} turn={2} collapsible>
        <div>trace log</div>
      </TraceSummary>,
    );
    const details = container.querySelector('details.trace-turn');
    expect(details).not.toBeNull();
    expect(details?.querySelector('summary')?.textContent).toContain('TURN #2');
    expect(details?.textContent).toContain('trace log');
  });

  it('opens only when asked — older turns start folded', () => {
    const { container, rerender } = render(
      <TraceSummary trace={recap({ outcome: 'ok' })} turn={1} collapsible defaultOpen />,
    );
    expect(container.querySelector('details')?.open).toBe(true);
    rerender(<TraceSummary trace={recap({ outcome: 'ok' })} turn={1} collapsible defaultOpen={false} />);
    expect(container.querySelector('details')?.open).toBe(false);
  });

  it('still shows the turn while it is streaming, before the recap arrives', () => {
    render(
      <TraceSummary trace={[{ panel: 'request', message: 'model:request', details: {} }]} turn={1} collapsible>
        <div>trace log</div>
      </TraceSummary>,
    );
    expect(screen.getByText('TURN #1')).toBeTruthy();
    expect(screen.getByText('Incomplete')).toBeTruthy();
    expect(screen.getByText('trace log')).toBeTruthy();
  });

  it('heads the card with outcome, model, provider, duration and cost', () => {
    render(<TraceSummary trace={recap({
      outcome: 'ok', model: 'gpt-4o', provider: 'openai', durationMs: 1200, costUsd: 0.0021,
      attempts: 1, tokens: { input: 1000, output: 250, cachedInput: 0 }, latencyMs: 1100,
    })} turn={3} />);

    expect(screen.getByText('TURN #3')).toBeTruthy();
    expect(screen.getByText('OK')).toBeTruthy();
    expect(screen.getByText('gpt-4o')).toBeTruthy();
    expect(screen.getByText('openai')).toBeTruthy();
    expect(screen.getByText('1.20s')).toBeTruthy();
    expect(screen.getByText('1,000 / 250')).toBeTruthy();
    // One attempt is the normal case: no retry pill.
    expect(screen.queryByText(/attempts/)).toBeNull();
  });

  it('shows n/a, not a measured 0, for tokens, speed and cost the provider did not report (ROUT-663)', () => {
    const { container } = render(<TraceSummary trace={recap({
      outcome: 'ok', model: 'claude-web', provider: 'anthropic-web', durationMs: 500, costUsd: null,
      attempts: 1, tokensUnknown: true, latencyMs: 400, ttftMs: 120,
    })} />);
    const text = container.textContent ?? '';
    expect(text).not.toContain('0 / 0');
    expect(text).not.toContain('T/s');
    expect(text).not.toContain('$0');
    expect(screen.getAllByText('n/a').length).toBe(3);
  });

  it('flags a retried request with the attempt count', () => {
    render(<TraceSummary trace={recap({ outcome: 'ok', attempts: 3, tokens: { input: 1, output: 1 } })} />);
    expect(screen.getByText('attempts: 3')).toBeTruthy();
  });

  it('falls back to incomplete on an outcome it does not know', () => {
    render(<TraceSummary trace={recap({ outcome: 'something-else' })} />);
    expect(screen.getByText('Incomplete')).toBeTruthy();
  });

  it('shows the cached tokens only when the provider served some', () => {
    const { rerender } = render(<TraceSummary trace={recap({ outcome: 'ok', tokens: { input: 10, output: 2, cachedInput: 0 } })} />);
    expect(screen.queryByText('Cached')).toBeNull();

    rerender(<TraceSummary trace={recap({ outcome: 'ok', tokens: { input: 10, output: 2, cachedInput: 512 } })} />);
    expect(screen.getByText('Cached')).toBeTruthy();
  });

  it('leaves out every section the pipeline had nothing to say about', () => {
    render(<TraceSummary trace={recap({ outcome: 'ok', tokens: { input: 1, output: 1 } })} />);
    expect(screen.queryByText('Guardrails')).toBeNull();
    expect(screen.queryByText('PII')).toBeNull();
    expect(screen.queryByText('Optimizers')).toBeNull();
    expect(screen.queryByText('Router overhead')).toBeNull();
  });

  it('reports guardrails, PII, optimizers and router overhead when they ran', () => {
    render(<TraceSummary trace={recap({
      outcome: 'blocked',
      guardrails: { rules: 4, triggered: 1, skipped: 1, injected: 2, blockedBy: 'topic:gpt-4o-mini' },
      pii: { request: 3, response: 1 },
      optimizers: { steps: 2, applied: 1, rolledBack: 1, savedTokens: 300 },
      overhead: { calls: 2, costUsd: 0.0004 },
    })} />);

    expect(screen.getByText('Blocked')).toBeTruthy();
    expect(screen.getByText('Guardrails')).toBeTruthy();
    expect(screen.getByText('Topic: gpt-4o-mini')).toBeTruthy();
    expect(screen.getByText('injected')).toBeTruthy();
    expect(screen.getByText('PII')).toBeTruthy();
    expect(screen.getByText('Optimizers')).toBeTruthy();
    expect(screen.getByText('rolled back')).toBeTruthy();
    expect(screen.getByText('300 tok')).toBeTruthy();
    expect(screen.getByText('Router overhead')).toBeTruthy();
  });

  it('shows a Compactor block separate from Optimizers when the recap carries one', () => {
    render(<TraceSummary trace={recap({
      outcome: 'ok',
      compactor: { checks: 2, skipped: 0, outcome: 'compacted', modelId: 'm1', tokensBefore: 9000, tokensAfter: 4000, steps: 3, applied: 2, savedTokens: 5000 },
    })} />);
    expect(screen.getByText('Compactor')).toBeTruthy();
    expect(screen.getByText('m1')).toBeTruthy();
    expect(screen.getByText('2/3')).toBeTruthy();
    expect(screen.queryByText('Optimizers')).toBeNull();
  });

  it('says when the compaction rewrote a provider prompt cache (ROUT-1069)', () => {
    const compactor = { checks: 1, skipped: 0, outcome: 'compacted', modelId: 'm1', tokensBefore: 900, tokensAfter: 300, steps: 1, applied: 1, savedTokens: 600 };
    const { unmount } = render(<TraceSummary trace={recap({ outcome: 'ok', compactor: { ...compactor, cacheRewrite: true } })} />);
    expect(screen.getByText('cache rewrite')).toBeTruthy();
    unmount();
    render(<TraceSummary trace={recap({ outcome: 'ok', compactor })} />);
    expect(screen.queryByText('cache rewrite')).toBeNull();
  });

  it('hides the Compactor block when the recap has none', () => {
    render(<TraceSummary trace={recap({ outcome: 'ok', optimizers: { steps: 1, applied: 1, rolledBack: 0, savedTokens: 10 } })} />);
    expect(screen.queryByText('Compactor')).toBeNull();
  });

  it('hides injected and rolled back when they are zero', () => {
    render(<TraceSummary trace={recap({
      outcome: 'ok',
      guardrails: { rules: 2, triggered: 0, skipped: 0, injected: 0 },
      optimizers: { steps: 1, applied: 1, rolledBack: 0, savedTokens: 10 },
    })} />);
    expect(screen.queryByText('injected')).toBeNull();
    expect(screen.queryByText('rolled back')).toBeNull();
    expect(screen.queryByText('blocked by')).toBeNull();
  });

  it('lists one row per failed attempt', () => {
    render(<TraceSummary trace={recap({
      outcome: 'error',
      errors: [{ model: 'gpt-4o', error: 'timeout' }, { error: 'connection reset' }],
    })} />);
    expect(screen.getByText('gpt-4o')).toBeTruthy();
    expect(screen.getByText(/timeout/)).toBeTruthy();
    // A failure that named no model still gets its row.
    expect(screen.getByText('unknown')).toBeTruthy();
    expect(screen.getByText(/connection reset/)).toBeTruthy();
  });

  it('lets a long unbroken error text wrap instead of being clipped', () => {
    render(<TraceSummary trace={recap({
      outcome: 'error',
      errors: [{ model: 'm', error: 'x'.repeat(200) }],
    })} />);
    const row = screen.getByText('m').parentElement as HTMLElement;
    expect(row.style.overflowWrap).toBe('anywhere');
    expect(row.style.minWidth).toBe('0');
  });
});

describe('TraceSummary cost (ROUT-986)', () => {
  it('shows the recap cost in green when the price is known', () => {
    const { container } = render(<TraceSummary trace={recap({ outcome: 'ok', costUsd: 0.003 })} />);
    const cost = screen.getByText('$0.00300000');
    expect(cost.style.color).toBe('#4ade80');
    expect(container).not.toBeNull();
  });

  it('shows a muted n/a with the reason when the cost is unknown, never $0.000', () => {
    render(<TraceSummary trace={recap({ outcome: 'ok', costUsd: null })} />);
    expect(screen.queryByText('$0.000')).toBeNull();
    const na = screen.getByText('n/a');
    expect((na.closest('[style]') as HTMLElement).style.color).toBe('var(--text-muted)');
    expect(na.getAttribute('title')).not.toBeNull();
  });

  it('a turn with no recap shows no cost, neither n/a nor a dollar amount (RLY-776)', () => {
    const { container } = render(<TraceSummary trace={[]} collapsible />);
    expect(screen.queryByText('n/a')).toBeNull();
    expect(container.textContent).not.toContain('$');
  });

  it('shows the subscription label for a turn and an overhead on a subscription (ROUT-1351)', () => {
    render(<TraceSummary trace={recap({ outcome: 'ok', costUsd: 0, billing: 'subscription', overhead: { calls: 1, costUsd: 0, billing: 'subscription' } })} />);
    expect(screen.getAllByText('Included in the subscription').length).toBe(2);
    expect(screen.queryByText('$0.000')).toBeNull();
  });

});

// ROUT-986 / L5: the card labels follow the dashboard language, never English on an Italian page.
describe('TraceSummary labels are translated (ROUT-986)', () => {
  afterEach(async () => { cleanup(); await i18n.changeLanguage('en'); });

  it('translates the metric, Compactor and overhead labels in Italian', async () => {
    await i18n.changeLanguage('it');
    render(<TraceSummary trace={recap({
      outcome: 'ok', costUsd: 0.001, tokens: { input: 10, output: 5, cachedInput: 2 }, latencyMs: 100, ttftMs: 20, tokensPerSec: 50,
      compactor: { checks: 2, skipped: 0, outcome: 'compacted', modelId: 'm1', tokensBefore: 9000, tokensAfter: 4000, steps: 3, applied: 2, savedTokens: 5000 },
      overhead: { calls: 1, costUsd: 0.0001 },
    })} />);
    for (const label of ['Token', 'In cache', 'Latenza', 'TTFT', 'Velocità', 'esito', 'modello', 'passi', 'risparmio', 'verifiche', 'chiamate', 'costo']) {
      expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    }
    expect(screen.queryByText('Latency')).toBeNull();
    expect(screen.queryByText('Speed')).toBeNull();
    expect(screen.queryByText('outcome')).toBeNull();
    expect(screen.queryByText('calls')).toBeNull();
  });

  it('every locale carries the card labels, none left empty', () => {
    const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'locales');
    const keys = ['tokens', 'cached', 'latency', 'ttft', 'speed', 'calls', 'cost', 'outcome', 'model', 'steps', 'saved', 'checks'];
    for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.json'))) {
      const summary = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf-8')).common.trace.summary;
      for (const k of keys) expect(typeof summary[k] === 'string' && summary[k].length > 0, `${f} ${k}`).toBe(true);
    }
  });
});

describe('TraceSummary reads every label from the catalog (ROUT-1071)', () => {
  afterEach(async () => { cleanup(); await i18n.changeLanguage('en'); });

  it('has no English label left on an Italian page', async () => {
    await i18n.changeLanguage('it');
    const { container } = render(<TraceSummary turn={2} trace={recap({
      outcome: 'blocked', attempts: 2,
      guardrails: { rules: 4, triggered: 1, skipped: 1, injected: 2, blockedBy: 'topic:gpt-4o-mini' },
      pii: { request: 3, response: 1 },
      optimizers: { steps: 2, applied: 1, rolledBack: 1, savedTokens: 300 },
      compactor: { checks: 1, skipped: 0, outcome: 'compacted', modelId: 'm1', tokensBefore: 9, tokensAfter: 4, steps: 1, applied: 1, savedTokens: 5 },
      errors: [{ error: 'timeout' }],
    })} />);
    const text = container.textContent ?? '';
    for (const english of ['TURN #', 'Blocked', 'attempts', 'rules', 'triggered', 'skipped', 'injected', 'blocked by', 'request', 'response', 'steps', 'applied', 'rolled back', 'saved', 'compacted', 'unknown']) {
      expect(text).not.toContain(english);
    }
    expect(screen.getByText('Compattata')).toBeTruthy();
    expect(screen.getByText('TURNO #2')).toBeTruthy();
  });
});
