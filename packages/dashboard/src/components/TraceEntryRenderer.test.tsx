import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import i18n from '../i18n';
import { TraceEntryRenderer, errorCodeLabel } from './TraceEntryRenderer';

// ponytail: test only the new guardrail/PII rendering paths added in BUG-1

describe('TraceEntryRenderer — guardrail:triggered', () => {
  it('shows REQUEST header when target=request', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'guardrail:triggered',
        panel: 'request',
        details: { rule: 'regex:competitor', target: 'request', block: true },
      }} />
    );
    expect(screen.getByText(/REQUEST GUARDRAIL BLOCKED/i)).toBeTruthy();
  });

  it('shows RESPONSE header when target=response', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'guardrail:triggered',
        panel: 'response',
        details: { rule: 'topic:score=0.20', target: 'response', block: true },
      }} />
    );
    expect(screen.getByText(/RESPONSE GUARDRAIL BLOCKED/i)).toBeTruthy();
  });

  it('shows RESPONSE header when target=both', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'guardrail:triggered',
        panel: 'request',
        details: { rule: 'semantic:safe', target: 'both', block: true },
      }} />
    );
    expect(screen.getByText(/RESPONSE GUARDRAIL BLOCKED/i)).toBeTruthy();
  });

  it('shows rule and block action summary', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'guardrail:triggered',
        panel: 'request',
        details: { rule: 'regex:competitor', target: 'request', block: true, log: true },
      }} />
    );
    expect(screen.getByText('Regex: competitor')).toBeTruthy();
    expect(screen.getByText('block+log')).toBeTruthy();
  });

  it('shows blockMessage when present', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'guardrail:triggered',
        panel: 'request',
        details: { rule: 'regex:x', target: 'request', block: true, blockMessage: 'Content blocked.' },
      }} />
    );
    expect(screen.getByText('Content blocked.')).toBeTruthy();
  });

  it('shows TRIGGERED (not BLOCKED) when block is not true', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'guardrail:triggered',
        panel: 'request',
        details: { rule: 'regex:x', target: 'request', log: true },
      }} />
    );
    expect(screen.getByText(/REQUEST GUARDRAIL TRIGGERED/i)).toBeTruthy();
  });

  it('handles guardrail:response-triggered with context-aware header', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'guardrail:response-triggered',
        panel: 'response',
        details: { rule: 'moderation:unsafe', target: 'response', block: true },
      }} />
    );
    expect(screen.getByText(/RESPONSE GUARDRAIL BLOCKED/i)).toBeTruthy();
  });
});

describe('TraceEntryRenderer — guardrail:evaluated', () => {
  it('shows GUARDRAILS EVALUATED (REQUEST) header for target=request', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'guardrail:evaluated',
        panel: 'request',
        details: {
          target: 'request',
          rules: [
            { rule: 'regex:competitor', outcome: 'passed', reason: 'regex:/competitor/i' },
            { rule: 'injection',        outcome: 'skipped' },
            { rule: 'topic',            outcome: 'triggered', reason: 'topic:score=0.85' },
          ],
        },
      }} />
    );
    expect(screen.getByText(/GUARDRAILS EVALUATED \(REQUEST\)/i)).toBeTruthy();
  });

  it('shows GUARDRAILS EVALUATED (RESPONSE) header for target=response', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'guardrail:evaluated',
        panel: 'response',
        details: {
          target: 'response',
          rules: [{ rule: 'moderation', outcome: 'passed' }],
        },
      }} />
    );
    expect(screen.getByText(/GUARDRAILS EVALUATED \(RESPONSE\)/i)).toBeTruthy();
  });

  it('renders each rule name', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'guardrail:evaluated',
        panel: 'request',
        details: {
          target: 'request',
          rules: [
            { rule: 'regex:bad', outcome: 'passed' },
            { rule: 'semantic',  outcome: 'triggered' },
            { rule: 'injection', outcome: 'skipped' },
          ],
        },
      }} />
    );
    expect(screen.getByText('Regex · bad')).toBeTruthy();
    expect(screen.getByText('Semantic')).toBeTruthy();
  });

  it('labels the injection rule as "Prompt injection"', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'guardrail:evaluated',
        panel: 'request',
        details: {
          target: 'request',
          rules: [{ rule: 'injection', outcome: 'skipped' }],
        },
      }} />
    );
    expect(screen.getByText('Prompt injection')).toBeTruthy();
  });

  it('says in words that a rule had no text to check (RLY-643)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'guardrail:evaluated',
        panel: 'request',
        details: { target: 'request', rules: [{ rule: 'injection', outcome: 'skipped', reason: 'no-text', scope: 'user' }] },
      }} />
    );
    expect(screen.getByText('No text to check')).toBeTruthy();
    expect(screen.queryByText('no-text')).toBeNull();
  });

  it('shows outcome chips: passed, triggered, skipped', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'guardrail:evaluated',
        panel: 'request',
        details: {
          target: 'request',
          rules: [
            { rule: 'a', outcome: 'passed' },
            { rule: 'b', outcome: 'triggered' },
            { rule: 'c', outcome: 'skipped' },
          ],
        },
      }} />
    );
    expect(screen.getByText('passed')).toBeTruthy();
    expect(screen.getByText('triggered')).toBeTruthy();
    expect(screen.getByText('skipped')).toBeTruthy();
  });

  it('shows reason text when present', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'guardrail:evaluated',
        panel: 'request',
        details: {
          target: 'request',
          rules: [{ rule: 'semantic', outcome: 'triggered', reason: 'semantic:92%' }],
        },
      }} />
    );
    expect(screen.getByText('Semantic: 92%')).toBeTruthy();
  });

  it('renders without crashing when rules array is empty', () => {
    const { container } = render(
      <TraceEntryRenderer entry={{
        message: 'guardrail:evaluated',
        panel: 'request',
        details: { target: 'request', rules: [] },
      }} />
    );
    expect(container).toBeTruthy();
  });
});

describe('TraceEntryRenderer — a skipped guardrail rule reads as a warning (RLY-641)', () => {
  const draw = (rules: unknown[]) => render(
    <TraceEntryRenderer entry={{ message: 'guardrail:evaluated', panel: 'request', details: { target: 'request', rules } }} />
  );
  /** The row of a rule: the parent of its name. */
  const row = (name: string) => screen.getByText(name).parentElement as HTMLElement;

  it('is drawn with the warning tokens and an icon, never faded', () => {
    draw([
      { rule: 'topic', outcome: 'skipped', target: 'request', reason: 'judge-failed: truncated reply', ms: 812, threshold: 0.5, score: 0.1, judgeRaw: '{"reason": "cut' },
      { rule: 'regex:x', outcome: 'passed' },
    ]);
    const skipped = row('Topic');
    expect(skipped.style.opacity).toBe('');
    expect(skipped.style.background).toBe('var(--warning-bg)');
    expect(skipped.querySelector('svg.lucide-triangle-alert')?.getAttribute('aria-hidden')).toBe('true');
    for (const text of ['judge-failed: truncated reply', '812 ms', '/ 0.50', 'skipped', 'Judge response']) {
      expect(screen.getByText(text).style.color, text).toBe('var(--warning-text)');
    }
    const passed = row('Regex · x');
    expect(passed.style.background).toBe('');
    expect(passed.querySelector('svg')).toBeNull();
  });

  it('lets the warning prevail over the red of a skipped injection rule', () => {
    draw([{ rule: 'injection', outcome: 'skipped', injects: true }]);
    expect(row('Prompt injection').style.background).toBe('var(--warning-bg)');
    expect(screen.getByText('Prompt injection').style.color).toBe('var(--text-primary)');
    expect(screen.getByText('injects').style.color).toBe('var(--warning-text)');
  });

  it('paints the scope label of a skipped rule with the warning tokens too', () => {
    draw([{ rule: 'topic', outcome: 'skipped', reason: 'no-text', scope: 'unknown-scope' }]);
    expect(screen.getByText('unknown-scope').style.color).toBe('var(--warning-text)');
  });
});

describe('TraceEntryRenderer — guardrail:evaluated judgeRaw', () => {
  it('renders "Judge response" summary when judgeRaw is present', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'guardrail:evaluated',
        panel: 'request',
        details: {
          target: 'request',
          rules: [{ rule: 'topic', outcome: 'triggered', judgeRaw: '{"score":0.9,"message":"off-topic"}' }],
        },
      }} />
    );
    expect(screen.getByText('Judge response')).toBeTruthy();
  });

  it('shows pretty-printed JSON inside details when judgeRaw is valid JSON', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'guardrail:evaluated',
        panel: 'request',
        details: {
          target: 'request',
          rules: [{ rule: 'moderation', outcome: 'passed', judgeRaw: '{"score":0.1}' }],
        },
      }} />
    );
    // pretty-printed JSON contains the key on its own line
    expect(screen.getByText(/score/)).toBeTruthy();
  });

  it('shows raw string inside details when judgeRaw is non-JSON', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'guardrail:evaluated',
        panel: 'request',
        details: {
          target: 'request',
          rules: [{ rule: 'topic', outcome: 'triggered', judgeRaw: 'not json at all' }],
        },
      }} />
    );
    expect(screen.getByText('not json at all')).toBeTruthy();
  });

  it('does not render "Judge response" when judgeRaw is absent', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'guardrail:evaluated',
        panel: 'request',
        details: {
          target: 'request',
          rules: [{ rule: 'regex:x', outcome: 'passed' }],
        },
      }} />
    );
    expect(screen.queryByText('Judge response')).toBeNull();
  });
});

describe('TraceEntryRenderer — pii:evaluated', () => {
  it('reports what was scanned when nothing was redacted', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'pii:evaluated',
        panel: 'request',
        details: {
          target: 'request',
          policies: { configured: 3, active: 2 },
          entities: ['EMAIL', 'PHONE'],
          customPatterns: 1,
          scanned: 412,
          redacted: [],
          counts: {},
          ms: 4,
        },
      }} />
    );
    expect(screen.getByText(/PII SCANNED \(REQUEST\)/i)).toBeTruthy();
    expect(screen.getByText('2/3')).toBeTruthy();       // policies active/configured
    expect(screen.getByText('412')).toBeTruthy();       // characters scanned
    expect(screen.getByText('4 ms')).toBeTruthy();
    // Nothing redacted, so no chips — but the entity types are still listed, collapsed
    expect(screen.queryByText(/×/)).toBeNull();
    expect(screen.getByText('entity types scanned')).toBeTruthy();
  });

  it('shows one chip per redacted entity with its occurrence count', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'pii:evaluated',
        panel: 'response',
        details: {
          target: 'response',
          mode: 'stream',
          entities: ['EMAIL', 'PHONE'],
          redacted: ['EMAIL', 'PHONE'],
          counts: { EMAIL: 2, PHONE: 1 },
        },
      }} />
    );
    expect(screen.getByText(/PII SCANNED \(RESPONSE\)/i)).toBeTruthy();
    expect(screen.getByText('stream')).toBeTruthy();
    expect(screen.getByText('Email address ×2')).toBeTruthy();
    expect(screen.getByText('Phone number ×1')).toBeTruthy();
  });

  it('falls back to the panel when the entry carries no target', () => {
    render(
      <TraceEntryRenderer entry={{ message: 'pii:evaluated', panel: 'request', details: { redacted: [] } }} />
    );
    expect(screen.getByText(/PII SCANNED \(REQUEST\)/i)).toBeTruthy();
  });
});

describe('TraceEntryRenderer — guardrail:injected', () => {
  it('lists the rules that injected and how much text they added', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'guardrail:injected',
        panel: 'request',
        details: { target: 'request', rules: ['tone', 'format'], chars: 128 },
        content: { injection: 'Answer politely.' },
      }} />
    );
    expect(screen.getByText('GUARDRAIL INJECTION')).toBeTruthy();
    expect(screen.getByText('tone')).toBeTruthy();
    expect(screen.getByText('format')).toBeTruthy();
    expect(screen.getByText('128')).toBeTruthy();
    expect(screen.getByText('injected text')).toBeTruthy();
    expect(screen.getByText('Answer politely.')).toBeTruthy();
  });

  it('names the rules when they arrive as { index, rule } objects', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'guardrail:injected',
        panel: 'request',
        details: { target: 'request', rules: [{ index: 1, rule: 'moderation:gpt-4o-mini' }, { index: 3, rule: 'topic:judge' }], chars: 123 },
      }} />
    );
    expect(screen.getByText('Moderation · gpt-4o-mini')).toBeTruthy();
    expect(screen.getByText('Topic · judge')).toBeTruthy();
    expect(screen.queryByText('[object Object]')).toBeNull();
  });

  it('omits the injected text when the router did not opt into content capture', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'guardrail:injected',
        panel: 'request',
        details: { rules: [], chars: 0 },
      }} />
    );
    expect(screen.getByText('GUARDRAIL INJECTION')).toBeTruthy();
    expect(screen.queryByText('injected text')).toBeNull();
  });
});

describe('TraceEntryRenderer — optimizer:step', () => {
  it('shows the token delta of an applied step', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'optimizer:step',
        panel: 'request',
        details: { id: 'caveman', outcome: 'applied', klass: 'lossy', tokensBefore: 900, tokensAfter: 600, saved: 300, ms: 12 },
      }} />
    );
    // ROUT-1071: catalog name, outcome and class in words, never the raw codes.
    expect(screen.getByText('OPTIMIZER Caveman')).toBeTruthy();
    expect(screen.getByText('Applied')).toBeTruthy();
    expect(screen.getByText('Lossy')).toBeTruthy();
    expect(screen.getByText('900 → 600')).toBeTruthy();
    expect(screen.getByText('300 tok')).toBeTruthy();
  });

  it('shows why a step rolled back', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'optimizer:step',
        panel: 'request',
        details: { id: 'caveman', outcome: 'rolled-back', reason: 'output longer than input' },
      }} />
    );
    expect(screen.getByText('Rolled back')).toBeTruthy();
    expect(screen.getByText(/output longer than input/)).toBeTruthy();
  });
});

describe('TraceEntryRenderer — budget:checked', () => {
  it('reads as OK when the call is within every limit', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'budget:checked',
        panel: 'request',
        details: { model: 'openai/gpt-4o', allowed: true, ms: 2 },
      }} />
    );
    expect(screen.getByText('BUDGET OK')).toBeTruthy();
    expect(screen.getByText('openai/gpt-4o')).toBeTruthy();
  });

  it('lists the violated limits when the call is blocked', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'budget:checked',
        panel: 'request',
        details: {
          model: 'openai/gpt-4o',
          allowed: false,
          violated: [{ metric: 'cost', window: 'day', limit: 5, current: 7.5 }],
        },
      }} />
    );
    expect(screen.getByText('BUDGET BLOCKED')).toBeTruthy();
    expect(screen.getByText('cost')).toBeTruthy();
    expect(screen.getByText('day')).toBeTruthy();
    expect(screen.getByText('$7.50 / $5.00')).toBeTruthy();
  });
});

describe('TraceEntryRenderer — egress:sent', () => {
  it('shows what was written back to the client', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'egress:sent',
        panel: 'response',
        details: { kind: 'completion', protocol: 'openai', status: 200, encoding: 'sse', frames: 42, bytes: 1024 },
      }} />
    );
    expect(screen.getByText('EGRESS SENT')).toBeTruthy();
    expect(screen.getByText('completion')).toBeTruthy();
    expect(screen.getByText('openai')).toBeTruthy();
    expect(screen.getByText('42')).toBeTruthy();
  });

  it('shows the error when the client got one', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'egress:sent',
        panel: 'response',
        details: { kind: 'error', status: 502, error: 'upstream unavailable' },
      }} />
    );
    expect(screen.getByText(/upstream unavailable/)).toBeTruthy();
  });
});

describe('TraceEntryRenderer — pii:scrubbed', () => {
  it('shows PII SCRUBBED header', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'pii:scrubbed',
        panel: 'request',
        details: { entities: ['EMAIL'] },
      }} />
    );
    expect(screen.getByText('PII SCRUBBED')).toBeTruthy();
  });

  it('renders entity badges', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'pii:scrubbed',
        panel: 'request',
        details: { entities: ['EMAIL', 'PHONE'] },
      }} />
    );
    expect(screen.getByText('Email address')).toBeTruthy();
    expect(screen.getByText('Phone number')).toBeTruthy();
  });

  it('renders with empty entities without crashing', () => {
    const { container } = render(
      <TraceEntryRenderer entry={{
        message: 'pii:scrubbed',
        panel: 'request',
        details: { entities: [] },
      }} />
    );
    expect(screen.getByText('PII SCRUBBED')).toBeTruthy();
    expect(container).toBeTruthy();
  });
});

// ── ScoreBar (lines 21-27) — string / null / NaN / color paths ───────────────
// ScoreBar is used inside router:recap for f.score/f.weight and p.winner.point
// Rendering via router:recap is the simplest surface that exercises the function.

describe('TraceEntryRenderer — ScoreBar numeric-string input (line 21)', () => {
  it('renders the bar when score is a numeric string (typeof value === string path)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'router:recap',
        details: {
          final: [{ rank: 1, model: 'openai/gpt-4o', score: '0.85' }],
          policies: [],
        },
      }} />
    );
    // parseFloat('0.85') → valid → rendered as fixed(3)
    expect(screen.getByText('0.850')).toBeTruthy();
  });

  it('renders em-dash when score is null (validValue == null path)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'router:recap',
        details: {
          final: [{ rank: 1, model: 'openai/gpt-4o', score: null }],
          policies: [],
        },
      }} />
    );
    // null → validValue null → renders —
    expect(screen.getByText('—')).toBeTruthy();
  });

  it('renders em-dash when score is NaN string (isNaN guard path)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'router:recap',
        details: {
          final: [{ rank: 1, model: 'openai/gpt-4o', score: 'not-a-number' }],
          policies: [],
        },
      }} />
    );
    // parseFloat('not-a-number') → NaN → validValue null → renders —
    expect(screen.getByText('—')).toBeTruthy();
  });

  it('renders yellow bar when score is between 0.4 and 0.7 (line 26 yellow branch)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'router:recap',
        details: {
          final: [{ rank: 1, model: 'model-a', score: 0.55 }],
          policies: [],
        },
      }} />
    );
    expect(screen.getByText('0.550')).toBeTruthy();
  });

  it('renders red bar when score is below 0.4 (line 26 red branch)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'router:recap',
        details: {
          final: [{ rank: 1, model: 'model-b', score: 0.2 }],
          policies: [],
        },
      }} />
    );
    expect(screen.getByText('0.200')).toBeTruthy();
  });
});

// ── router:recap — empty final / no policies (lines 272-317) ─────────────────

describe('TraceEntryRenderer — router:recap fallback paths', () => {
  it('shows "No ranking data" when final array is empty (line 273-278)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'router:recap',
        details: { final: [], policies: [] },
      }} />
    );
    expect(screen.getByText(/No ranking data/)).toBeTruthy();
  });

  it('shows "No policy data" when policies array is empty (line 315)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'router:recap',
        details: { final: [], policies: [] },
      }} />
    );
    expect(screen.getByText(/No policy data/)).toBeTruthy();
  });

  it('renders policy type labels and winner with ScoreBar (lines 283-296)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'router:recap',
        details: {
          final: [{ rank: 1, model: 'openai/gpt-4o', score: 0.9 }],
          policies: [
            {
              type: 'llm',
              weight: 1.0,
              winner: { model: 'openai/gpt-4o', point: 0.9 },
              scores: [{ model: 'openai/gpt-4o', point: 0.9 }],
            },
          ],
        },
      }} />
    );
    expect(screen.getByText('AI routing policy')).toBeTruthy();
    expect(screen.getAllByText(/openai\/gpt-4o/).length).toBeGreaterThan(0);
  });

  it('renders all policy type label translations (rate-limit, budget-remaining, semantic-intent, model-preference)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'router:recap',
        details: {
          final: [],
          policies: [
            { type: 'rate-limit',       weight: 1, scores: [] },
            { type: 'budget-remaining', weight: 1, scores: [] },
            { type: 'semantic-intent',  weight: 1, scores: [] },
            { type: 'model-preference', weight: 1, scores: [] },
            { type: 'custom-policy',    weight: 1, scores: [] },
          ],
        },
      }} />
    );
    expect(screen.getByText('Rate limit policy')).toBeTruthy();
    expect(screen.getByText('Budget remaining policy')).toBeTruthy();
    expect(screen.getByText('Semantic intent policy')).toBeTruthy();
    expect(screen.getByText('Model preference policy')).toBeTruthy();
    expect(screen.getByText('custom-policy')).toBeTruthy();
  });

  it('renders "all scores" details when policy has >1 scores (line 298-309)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'router:recap',
        details: {
          final: [{ rank: 1, model: 'a', score: 0.8 }],
          policies: [
            {
              type: 'llm',
              weight: 0.5,
              winner: { model: 'a', point: 0.8 },
              scores: [
                { model: 'a', point: 0.8 },
                { model: 'b', point: 0.3 },
              ],
            },
          ],
        },
      }} />
    );
    expect(screen.getByText('all scores')).toBeTruthy();
  });
});

// ── router:intake — excludedByLimits rendering (lines 233-250) ───────────────

describe('TraceEntryRenderer — router:intake', () => {
  it('renders intake details section', () => {
    cleanup();
    render(
      <TraceEntryRenderer entry={{
        message: 'router:intake',
        details: {
          model: 'openai/gpt-4o',
          messageCount: 3,
          routerId: 'proj-1',
          excludedByLimits: [],
        },
      }} />
    );
    expect(screen.getAllByText('openai/gpt-4o').length).toBeGreaterThan(0);
    expect(screen.getByText('Messages')).toBeTruthy();
    // the router id is an internal id, not content (DESIGN principle 4)
    expect(screen.queryByText('proj-1')).toBeNull();
  });

  it('shows the resolved connection model next to the name the client sent (ROUT-1029)', () => {
    cleanup();
    render(
      <TraceEntryRenderer entry={{
        message: 'router:intake',
        details: {
          model: 'claude-sonnet-5-5',
          resolvedModels: ['anthropic-oauth/claude-sonnet-5-5'],
          messageCount: 1,
          routerId: 'proj-1',
        },
      }} />
    );
    expect(screen.getByText('Resolved to')).toBeTruthy();
    expect(screen.getByText('anthropic-oauth/claude-sonnet-5-5')).toBeTruthy();
    expect(screen.getByText('claude-sonnet-5-5')).toBeTruthy();
  });

  it('renders EXCLUDED BY LIMITS section when excludedByLimits is non-empty (lines 234-250)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'router:intake',
        details: {
          model: 'openai/gpt-4o',
          messageCount: 1,
          routerId: 'proj-1',
          excludedByLimits: [
            {
              model: 'anthropic/claude-3',
              violated: [
                { metric: 'rpm', window: '1m', current: 60, limit: 60 },
              ],
            },
          ],
        },
      }} />
    );
    expect(screen.getByText(/EXCLUDED BY LIMITS/)).toBeTruthy();
    expect(screen.getByText('anthropic/claude-3')).toBeTruthy();
    expect(screen.getByText('rpm')).toBeTruthy();
    expect(screen.getByText('60 / 60')).toBeTruthy();
  });

  it('names the spend group whose limit excluded the model', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'router:intake',
        details: {
          model: 'openai/gpt-4o',
          messageCount: 1,
          excludedByLimits: [
            { model: 'anthropic/claude-3', violated: [{ metric: 'calls', window: 'monthly', current: 2, limit: 2, group: 'team-a' }] },
          ],
        },
      }} />
    );
    expect(screen.getByText('Group: team-a')).toBeTruthy();
  });

  it('renders excluded model with empty violated array (exc.violated?.length falsy path)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'router:intake',
        details: {
          model: 'openai/gpt-4o',
          messageCount: 1,
          routerId: 'proj-1',
          excludedByLimits: [
            { model: 'anthropic/claude-3', violated: [] },
          ],
        },
      }} />
    );
    expect(screen.getByText('anthropic/claude-3')).toBeTruthy();
  });
});

// ── Remaining entry types — model:prompt, model:thinking, model:request, fallback pre ──

describe('TraceEntryRenderer — other entry types', () => {
  it('renders model:prompt with summary truncation at 100 chars', () => {
    const longPrompt = 'A'.repeat(120);
    render(
      <TraceEntryRenderer entry={{
        message: 'model:prompt',
        details: { modelId: 'openai/gpt-4o', prompt: longPrompt },
      }} />
    );
    // the whole prompt is in the page, in a block that scrolls
    const block = screen.getByLabelText('model:prompt');
    expect(block.textContent).toContain(longPrompt);
    expect(block.className).toContain('trace-block');
    expect(block.getAttribute('tabindex')).toBe('0');
  });

  it('renders model:prompt without ellipsis when prompt <= 100 chars', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'model:prompt',
        details: { modelId: 'openai/gpt-4o', prompt: 'short prompt' },
      }} />
    );
    // appears in both <summary> and <pre> — just confirm at least one exists
    expect(screen.getAllByText('short prompt').length).toBeGreaterThan(0);
  });

  it('renders model:thinking with summary truncation at 80 chars', () => {
    const longText = 'B'.repeat(100);
    render(
      <TraceEntryRenderer entry={{
        message: 'model:thinking',
        details: { text: longText },
      }} />
    );
    expect(screen.getByLabelText('model:thinking').textContent).toBe(longText);
  });

  it('renders model:thinking without ellipsis when text <= 80 chars', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'model:thinking',
        details: { text: 'short thinking' },
      }} />
    );
    // appears in both <summary> and <pre> — just confirm at least one exists
    expect(screen.getAllByText('short thinking').length).toBeGreaterThan(0);
  });

  it('renders model:request with technical details', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'model:request',
        details: { model: 'openai/gpt-4o', temperature: 0 },
      }} />
    );
    expect(screen.getByText('model:request')).toBeTruthy();
    // every reported value is visible with its label, none behind a toggle
    expect(screen.getByText('Temperature')).toBeTruthy();
    expect(screen.getByText('openai/gpt-4o')).toBeTruthy();
    expect(screen.getByText('0')).toBeTruthy();
  });

  it('renders model:success with systemPrompt and responseText', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'model:success',
        details: {
          inputTokens: 10,
          systemPrompt: 'Be helpful.',
          responseText: 'Hello!',
          responseJSON: { id: 'chatcmpl-1' },
        },
      }} />
    );
    expect(screen.getByText('system prompt')).toBeTruthy();
    expect(screen.getByText('Be helpful.')).toBeTruthy();
    expect(screen.getByText('response text')).toBeTruthy();
    expect(screen.getByText('Hello!')).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Recomposed response' }).textContent).toContain('"chatcmpl-1"');
  });

  it('renders prompts and answers from the gated content field', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'model:success',
        details: { inputTokens: 10 },
        content: { systemPrompt: 'Be helpful.', responseText: 'Hello!', responseJSON: { id: 'chatcmpl-1' } },
      }} />
    );
    expect(screen.getByText('Be helpful.')).toBeTruthy();
    expect(screen.getByText('Hello!')).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Recomposed response' }).textContent).toContain('"chatcmpl-1"');
  });

  it('renders model:thinking text from the content field', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'model:thinking',
        details: { modelId: 'gpt-4o' },
        content: { text: 'let me think' },
      }} />
    );
    expect(screen.getAllByText('let me think').length).toBeGreaterThan(0);
  });

  it('renders fallback pre block for unknown message types', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'unknown:event',
        details: { foo: 'bar' },
      }} />
    );
    expect(screen.getByText('unknown:event')).toBeTruthy();
    expect(screen.getByText('foo')).toBeTruthy();
    expect(screen.getByText('bar')).toBeTruthy();
  });

  it('renders cache:embedding with fallback badge when fallback=true', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'cache:embedding',
        details: {
          modelId: 'text-embedding-3-small',
          upstreamModelId: 'openai/gpt-4o',
          provider: 'openai',
          source: 'request',
          endpoint: 'https://api.openai.com/v1',
          fallback: true,
          attempt: 2,
        },
      }} />
    );
    expect(screen.getByText(/CACHE EMBEDDING CALL/)).toBeTruthy();
    expect(screen.getByText(/fallback #2/)).toBeTruthy();
  });

  it('renders cache:hit with TTL-extended badge when ttlExtended=true', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'cache:hit',
        details: {
          modelId: 'openai/gpt-4o',
          similarity: 0.95,
          embeddingModel: 'text-embedding-3-small',
          ttlExtended: true,
        },
      }} />
    );
    expect(screen.getByText(/CACHE HIT/)).toBeTruthy();
    expect(screen.getByText(/TTL extended/)).toBeTruthy();
    expect(screen.getByText('text-embedding-3-small')).toBeTruthy();
  });

  it('renders cache:miss with embedding model when present', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'cache:miss',
        details: { embeddingModel: 'text-embedding-3-small' },
      }} />
    );
    expect(screen.getByText(/CACHE MISS/)).toBeTruthy();
    expect(screen.getByText('text-embedding-3-small')).toBeTruthy();
  });

  it('renders cache:miss without embedding model (embeddingModel falsy branch)', () => {
    const { container } = render(
      <TraceEntryRenderer entry={{
        message: 'cache:miss',
        details: {},
      }} />
    );
    expect(screen.getByText(/CACHE MISS/)).toBeTruthy();
    expect(container).toBeTruthy();
  });

  it('renders cache:hit without embeddingModel (embeddingModel falsy branch)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'cache:hit',
        details: { modelId: 'openai/gpt-4o', similarity: 0.9, ttlExtended: false },
      }} />
    );
    expect(screen.getByText(/CACHE HIT/)).toBeTruthy();
    // no TTL extended badge
    expect(screen.queryByText(/TTL extended/)).toBeNull();
  });

  it('renders cache:embedding without fallback badge when fallback=false (fallback falsy branch)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'cache:embedding',
        details: {
          modelId: 'text-embedding-3-small',
          upstreamModelId: 'openai/gpt-4o',
          provider: 'openai',
          source: 'request',
          endpoint: 'https://api.openai.com/v1',
          fallback: false,
        },
      }} />
    );
    expect(screen.getByText(/CACHE EMBEDDING CALL/)).toBeTruthy();
    // No "fallback #N" badge span (only rawDetails may mention "fallback" as JSON key)
    expect(screen.queryByText(/fallback #/)).toBeNull();
  });

  it('renders cache:embedding with missing fields showing — fallbacks (line 167-183 ?? branches)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'cache:embedding',
        details: {},
      }} />
    );
    expect(screen.getByText(/CACHE EMBEDDING CALL/)).toBeTruthy();
    // All ?? '—' fallbacks fire when fields are absent
    const dashes = screen.getAllByText('—');
    expect(dashes.length).toBeGreaterThan(0);
  });

  it('renders cache:hit with missing modelId showing — fallback (line 200 ?? branch)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'cache:hit',
        details: { similarity: 0.5 },
      }} />
    );
    expect(screen.getByText(/CACHE HIT/)).toBeTruthy();
    expect(screen.getByText('—')).toBeTruthy();
  });

  it('renders model:success without systemPrompt/responseText/responseJSON (null branches)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'model:success',
        details: { inputTokens: 5 },
      }} />
    );
    expect(screen.getByText('model:success')).toBeTruthy();
    expect(screen.getByText('Input tokens')).toBeTruthy();
    expect(screen.queryByText('system prompt')).toBeNull();
    expect(screen.queryByText('response text')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Recomposed response' })).toBeNull();
  });

  it('renders a model:success without token count as "Total tokens: n/a", not a raw flag (ROUT-663)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'model:success',
        details: { tokensUnknown: true, latencyMs: 28 },
      }} />
    );
    expect(screen.getByText('Total tokens')).toBeTruthy();
    expect(screen.getByText('n/a')).toBeTruthy();
    expect(screen.queryByText('tokensUnknown')).toBeNull();
    expect(screen.queryByText('true')).toBeNull();
  });

  it('renders model:prompt with null prompt (line 93/96 ?? branch)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'model:prompt',
        details: { modelId: 'openai/gpt-4o', prompt: null },
      }} />
    );
    expect(screen.getByText('model:prompt')).toBeTruthy();
  });

  it('renders model:thinking with null text (line 103/107 ?? branch)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'model:thinking',
        details: { text: null },
      }} />
    );
    expect(screen.getByText('model:thinking')).toBeTruthy();
  });

  it('renders entry with null details (line 57 ?? branch)', () => {
    const { container } = render(
      <TraceEntryRenderer entry={{
        message: 'unknown:event',
        details: null,
      }} />
    );
    expect(container).toBeTruthy();
  });

  it('renders model:request without systemPrompt/responseText (rawDetails shows)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'model:request',
        details: { model: 'gpt-4', temperature: 1, extra: 'data' },
      }} />
    );
    expect(screen.getByText('Temperature')).toBeTruthy();
    expect(screen.getByText('extra')).toBeTruthy();
  });

  it('renders model:error with red preStyle border and color (lines 53/62/65 isError branches)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'model:error',
        details: { error: 'timeout', code: 500 },
      }} />
    );
    expect(screen.getByText('model:error')).toBeTruthy();
    // preStyle isError → red border rendered (visual only, just verify no crash)
    expect(screen.getByText('timeout')).toBeTruthy();
    expect(screen.getByText('500')).toBeTruthy();
  });

  it('renders cache:embedding with attempt absent (line 160 attempt ?? — branch)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'cache:embedding',
        details: { fallback: true }, // attempt absent → '—'
      }} />
    );
    expect(screen.getByText(/CACHE EMBEDDING CALL/)).toBeTruthy();
    expect(screen.getByText(/fallback #—/)).toBeTruthy();
  });

  it('renders router:intake with excludedByLimits absent (line 233 ?? branch)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'router:intake',
        details: { model: 'gpt-4', messageCount: 1, routerId: 'p1' },
      }} />
    );
    // excludedByLimits absent → ?? [] → length 0 → no EXCLUDED section
    expect(screen.queryByText(/EXCLUDED BY LIMITS/)).toBeNull();
  });

  it('renders router:intake with excluded model without violated field (line 240 ?? branch)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'router:intake',
        details: {
          model: 'gpt-4', messageCount: 1, routerId: 'p1',
          excludedByLimits: [{ model: 'anthropic/claude-3' }], // violated absent
        },
      }} />
    );
    expect(screen.getByText('anthropic/claude-3')).toBeTruthy();
  });

  it('renders router:recap with rank > 1 entries (line 264/265 rank !== 1 branches)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'router:recap',
        details: {
          final: [
            { rank: 1, model: 'model-a', score: 0.9 },
            { rank: 2, model: 'model-b', score: 0.5 },
          ],
          policies: [],
        },
      }} />
    );
    expect(screen.getByText('#2')).toBeTruthy();
  });

  it('renders router:recap with policies absent (line 282 policies ?? [] branch)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'router:recap',
        details: { final: [] }, // policies absent → ?? []
      }} />
    );
    expect(screen.getByText(/No policy data/)).toBeTruthy();
  });

  it('renders router:recap winner with score (not point) fallback (line 295 point ?? score)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'router:recap',
        details: {
          final: [],
          policies: [{
            type: 'llm', weight: 1.0,
            winner: { model: 'model-a', score: 0.8 }, // point absent → use score
            scores: [],
          }],
        },
      }} />
    );
    expect(screen.getByText('AI routing policy')).toBeTruthy();
  });

  it('renders router:recap all-scores with score fallback (line 305 s.point ?? s.score)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'router:recap',
        details: {
          final: [],
          policies: [{
            type: 'llm', weight: 1.0,
            winner: { model: 'a', score: 0.9 },
            scores: [
              { model: 'a', score: 0.9 },   // point absent → use score
              { model: 'b', score: 0.4 },
            ],
          }],
        },
      }} />
    );
    expect(screen.getByText('all scores')).toBeTruthy();
  });

  it('renders guardrail:triggered with missing target (line 330 target ?? — branch)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'guardrail:triggered',
        panel: 'request',
        details: { rule: 'regex:x', block: false, log: false },
        // target absent → ?? '—'
      }} />
    );
    expect(screen.getAllByText('—').length).toBeGreaterThan(0);
  });

  it('renders guardrail:triggered with missing rule (line 336 rule ?? — branch)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'guardrail:triggered',
        panel: 'request',
        details: { target: 'request' }, // rule absent → ?? '—'
      }} />
    );
    // '—' appears for both target span text fallback and rule value
    expect(screen.getAllByText('—').length).toBeGreaterThan(0);
  });

  it('renders guardrail:triggered with no block/log showing — action (line 340 && branches)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'guardrail:triggered',
        panel: 'request',
        details: { target: 'request', rule: 'r', block: false, log: false },
      }} />
    );
    // [false && 'block', false && 'log'].filter(Boolean) → [] → '—'
    expect(screen.getByText('—')).toBeTruthy();
  });

  it('renders guardrail:triggered without blockMessage (line 353 blockMessage falsy branch)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'guardrail:triggered',
        panel: 'request',
        details: { rule: 'r', target: 'request', block: true },
        // blockMessage absent → && false → no italic block
      }} />
    );
    expect(screen.getByText(/REQUEST GUARDRAIL BLOCKED/)).toBeTruthy();
  });

  it('renders pii:scrubbed with empty entities array (line 413 && false branch)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'pii:scrubbed',
        panel: 'request',
        details: { entities: [] },
      }} />
    );
    expect(screen.getByText('PII SCRUBBED')).toBeTruthy();
    // entities empty → Array.isArray true && length 0 → && false → no badges
    expect(screen.queryByText('Email address')).toBeNull();
  });
});

describe('TraceEntryRenderer — router:recap with every policy failed', () => {
  it('explains the policy failure instead of "No policy data"', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'router:recap',
        details: {
          final: [{ rank: 1, model: 'openai/gpt-4o', score: 0.5 }],
          policies: [],
          failedPolicies: [{ type: 'llm', error: 'llm policy: all models failed' }],
        },
      }} />
    );
    expect(screen.queryByText(/No policy data/i)).toBeNull();
    expect(screen.getAllByText(/Policies failed/i).length).toBe(1);
    expect(screen.getByText('No policy produced scores')).toBeTruthy();
  });
});

describe('TraceEntryRenderer — router:call-config', () => {
  it('renders tier, signals and per-model applied/skipped settings', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'router:call-config',
        panel: 'router-response',
        details: {
          tier: 'high', source: 'profile',
          signals: { estimatedInputTokens: 20000, hasTools: true, messageCount: 3 },
          thresholds: { mediumFromTokens: 2000, highFromTokens: 16000 },
          desired: { effort: 'high', maxOutputTokens: 4096 },
          perModel: [{ model: 'openai/gpt-4o', applied: { effort: 'high' }, skipped: [{ setting: 'verbosity', reason: 'unsupported' }] }],
        },
      }} />
    );
    expect(screen.getByText('openai/gpt-4o')).toBeTruthy();
    expect(screen.getByText(/20000/)).toBeTruthy();
    expect(screen.getByText(/2000 \/ 16000/)).toBeTruthy();
  });

  it('enabled with no policy on (ROUT-306): says so, no tier, request not modified', () => {
    render(<TraceEntryRenderer entry={{ message: 'router:call-config', panel: 'router-response', details: { inactive: 'no_policy', source: 'router' } }} />);
    expect(screen.getByTestId('call-config-trace-inactive')).toHaveTextContent('Call configuration is on but no policy is enabled: request not modified.');
    expect(screen.queryByTestId('call-config-trace-desired')).toBeNull();
  });

  it('values mode: proposal column, adjustments, combined values and the warning, always visible (ROUT-841 v3, L10)', () => {
    const { container } = render(
      <TraceEntryRenderer entry={{
        message: 'router:call-config',
        panel: 'router-response',
        details: {
          tier: 'low', source: 'router', valuesCombined: true, warnings: ['low_tier_high_effort'],
          signals: { estimatedInputTokens: 6, hasTools: false, messageCount: 1, requestedOutputTokens: 20000 },
          thresholds: { mediumFromTokens: 2000, highFromTokens: 16000, highFromOutputTokens: 16000 },
          policies: [
            { type: 'tokens', weight: 2, status: 'ok', tier: 'low', latencyMs: 0 },
            { type: 'llm', weight: 1, status: 'ok', tier: 'high', mode: 'values', model: 'openai/gpt-5-nano', latencyMs: 900, proposed: { effort: 'high', maxOutputTokens: 4000 }, adjusted: { maxOutputTokens: 'clamped', verbosity: 'not_managed' } },
          ],
          desired: { effort: 'high', maxOutputTokens: 1675 },
          perModel: [],
        },
      }} />
    );
    const proposal = screen.getByTestId('call-config-trace-proposal');
    expect(proposal).toHaveTextContent('Proposal: Effort high · Max output tokens 4000');
    expect(proposal).toHaveTextContent('Max output tokens brought into range, Verbosity ignored (not managed)');
    expect(screen.getByText(/advanced mode/)).toBeTruthy();
    expect(screen.getByTestId('call-config-trace-desired')).toHaveTextContent('Combined from the policies Effort high · Max output tokens 1675');
    expect(screen.getByTestId('call-config-trace-warning')).toHaveTextContent('Tier low with effort high');
    expect(screen.getByText('Output tokens requested')).toBeTruthy();
    expect(screen.getByText('— / 16000')).toBeTruthy();
    // L10: nothing of this sits inside a collapsible <details>.
    for (const id of ['call-config-trace-proposal', 'call-config-trace-desired', 'call-config-trace-warning']) {
      expect(screen.getByTestId(id).closest('details')).toBeNull();
    }
    expect(container.querySelectorAll('details').length).toBe(0);
  });

  it('says where the effort came from under fixed effort per task, and nothing when the option is off (ROUT-1251)', () => {
    const entry = (extra: object) => ({ message: 'router:call-config', details: { tier: 'low', source: 'router', desired: { effort: 'low' }, ...extra } });
    const { rerender } = render(<TraceEntryRenderer entry={entry({ effortReason: 'remembered' })} />);
    expect(screen.getByText('Fixed effort')).toBeTruthy();
    expect(screen.getByText('kept from the task')).toBeTruthy();
    rerender(<TraceEntryRenderer entry={entry({ effortReason: 'from_the_future' })} />);
    expect(screen.getByText('reason not recognized')).toBeTruthy();
    expect(screen.queryByText(/from_the_future/)).toBeNull();
    rerender(<TraceEntryRenderer entry={entry({})} />);
    expect(screen.queryByText('Fixed effort')).toBeNull();
  });

  it('tier mode keeps the "Configured" label and shows no proposal', () => {
    render(<TraceEntryRenderer entry={{ message: 'router:call-config', details: { tier: 'low', source: 'router', policies: [{ type: 'llm', weight: 1, status: 'ok', tier: 'low' }], desired: { effort: 'low' } } }} />);
    expect(screen.queryByTestId('call-config-trace-proposal')).toBeNull();
    expect(screen.getByTestId('call-config-trace-desired')).toHaveTextContent('Configured');
  });

  it('renders callSettings on model:request', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'model:request',
        panel: 'router-response',
        details: { callSettings: { applied: { maxOutputTokens: 777 } } },
      }} />
    );
    expect(screen.getAllByText(/Max output tokens 777/).length).toBeGreaterThan(0);
  });
});

describe('TraceEntryRenderer — ranking algorithm (ROUT-298)', () => {
  it('shows the algorithm line on router:recap', () => {
    render(<TraceEntryRenderer entry={{ message: 'router:recap', details: { rankingAlgorithm: 'default', rankingSource: 'router', final: [{ rank: 1, model: 'a/b', score: 0.5 }] } }} />);
    expect(screen.getByText(/Ranking algorithm:/)).toBeTruthy();
    expect(screen.getByText('Default')).toBeTruthy();
  });

  it('omits the line on old traces without the field', () => {
    render(<TraceEntryRenderer entry={{ message: 'router:recap', details: { final: [{ rank: 1, model: 'a/b', score: 0.5 }] } }} />);
    expect(screen.queryByText(/Ranking algorithm:/)).toBeNull();
  });

  it('renders orchestrator:recap as a recap with its own heading', () => {
    render(<TraceEntryRenderer entry={{ message: 'orchestrator:recap', details: { rankingAlgorithm: 'default', final: [{ rank: 1, routerId: 'r1', model: 'Router A', score: 0.9 }] } }} />);
    expect(screen.getByText('ORCHESTRATOR RANKING')).toBeTruthy();
    expect(screen.getByText('Router A')).toBeTruthy();
    expect(screen.getByText('0.900')).toBeTruthy();
  });
});

describe('TraceEntryRenderer — captured text (ROUT-439)', () => {
  it('shows the prompt messages of a content:* snapshot as role + text', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'content:received',
        panel: 'request',
        details: {},
        content: { messages: [{ role: 'system', content: 'be brief' }, { role: 'user', content: [{ type: 'text', text: 'hello there' }] }] },
      }} />
    );
    expect(screen.getByText('be brief')).toBeTruthy();
    expect(screen.getByText('hello there')).toBeTruthy();
    expect(screen.getByText('user')).toBeTruthy();
  });

  it('shows the answer text of a response snapshot body', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'content:returned',
        panel: 'response',
        details: { status: 200 },
        content: { body: { choices: [{ message: { role: 'assistant', content: 'the answer' } }] } },
      }} />
    );
    expect(screen.getByText('the answer')).toBeTruthy();
  });

  it('shows the streamed answer on model:success and the prompt of an extra call', () => {
    render(
      <>
        <TraceEntryRenderer entry={{ message: 'model:success', panel: 'response', details: { modelId: 'm' }, content: { responseText: 'streamed text' } }} />
        <TraceEntryRenderer entry={{ message: 'model:request', panel: 'request', details: { modelId: 'm', callType: 'judge' }, content: { messages: [{ role: 'user', content: 'judge me' }] } }} />
      </>
    );
    expect(screen.getByText('streamed text')).toBeTruthy();
    expect(screen.getByText('judge me')).toBeTruthy();
  });

  it('collapses each captured text by default and expands one block independently', () => {
    const long = 'x'.repeat(400);
    render(<TraceEntryRenderer entry={{ message: 'content:received', panel: 'request', details: {}, content: { messages: [{ role: 'system', content: long }, { role: 'user', content: 'second ' + long }] } }} />);
    const [first, second] = screen.getAllByRole('button') as [HTMLElement, HTMLElement];
    expect(first.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText(long)).toBeNull();
    fireEvent.click(first);
    expect(screen.getByText(long)).toBeTruthy();
    expect(second.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(first);
    expect(screen.queryByText(long)).toBeNull();
  });

  it('shows no captured text block when the entry carries no content', () => {
    render(<TraceEntryRenderer entry={{ message: 'content:received', panel: 'request', details: {} }} />);
    expect(screen.queryByText('Captured text')).toBeNull();
  });
});

describe('TraceEntryRenderer — compactor', () => {
  it('renders compactor:check with outcome, model, tokens and optional summary', () => {
    render(<TraceEntryRenderer entry={{
      message: 'compactor:check', panel: 'request',
      details: { outcome: 'compacted', modelId: 'openai/gpt-4o', contextWindow: 8000, target: 6400, estimatedTokens: 9000, tokensBefore: 9000, tokensAfter: 5000, summary: { modelId: 'openai/mini', costUsd: 0.0002, cached: false } },
    }} />);
    expect(screen.getByText('COMPACTOR CHECK')).toBeTruthy();
    expect(screen.getByText('Compacted')).toBeTruthy();
    expect(screen.getByText('9000 → 5000')).toBeTruthy();
    expect(screen.getByText('openai/mini')).toBeTruthy();
  });

  it('renders the prompt cache rows of compactor:check (ROUT-1069)', () => {
    render(<TraceEntryRenderer entry={{
      message: 'compactor:check', panel: 'request',
      details: { outcome: 'compacted', modelId: 'm', estimatedTokens: 950, tokensBefore: 950, tokensAfter: 300, promptCache: 'protected', triggerTokens: 900, reusedMessages: 7, cacheRewrite: true },
    }} />);
    for (const label of ['Prompt cache', 'Prefix kept', 'runs over (tokens)', '900', 'Messages sent as before', '7', 'cache rewrite', 'yes']) {
      expect(screen.getByText(label)).toBeTruthy();
    }
  });

  it('renders compactor:check without tokensBefore or summary', () => {
    render(<TraceEntryRenderer entry={{
      message: 'compactor:check', panel: 'request',
      details: { outcome: 'fits', modelId: 'm', estimatedTokens: 100 },
    }} />);
    expect(screen.getByText('Fits')).toBeTruthy();
    expect(screen.getByText('100')).toBeTruthy();
    expect(screen.queryByText('summary model')).toBeNull();
  });

  it('renders compactor:step with outcome, tokens, cached and reason', () => {
    render(<TraceEntryRenderer entry={{
      message: 'compactor:step', panel: 'request',
      details: { id: 'summarize', outcome: 'failed', tokensBefore: 10, tokensAfter: 10, cached: true, reason: 'timeout' },
    }} />);
    expect(screen.getByText('COMPACTOR summarize')).toBeTruthy();
    expect(screen.getByText('Failed')).toBeTruthy();
    expect(screen.getByText('timeout')).toBeTruthy();
    expect(screen.getByText('cached')).toBeTruthy();
  });
});

describe('TraceEntryRenderer — trace codes read in words (ROUT-1071)', () => {
  const draw = (message: string, details: Record<string, unknown>) => render(<TraceEntryRenderer entry={{ message, panel: 'request', details }} />);

  it('names the compactor policy and translates a skipped check', () => {
    const { unmount } = draw('compactor:step', { id: 'llm-summary', outcome: 'noop', tokensBefore: 10, tokensAfter: 10, reason: 'no-gain' });
    expect(screen.getByText('COMPACTOR LLM summary')).toBeTruthy();
    expect(screen.getByText('No change')).toBeTruthy();
    expect(screen.getByText('The result was not shorter, so it was discarded.')).toBeTruthy();
    expect(screen.queryByText('no-gain')).toBeNull();
    unmount();
    draw('compactor:check', { outcome: 'skipped', modelId: 'm', estimatedTokens: 9000, reason: 'exceeds-context-window' });
    expect(screen.getByText('Skipped')).toBeTruthy();
    expect(screen.getByText(/does not fit the context window of this model/)).toBeTruthy();
    expect(screen.queryByText('exceeds-context-window')).toBeNull();
  });

  it('says in words that a cut summary or rewrite was not used (RLY-625)', async () => {
    await i18n.changeLanguage('it');
    try {
      draw('compactor:step', { id: 'llm-summary', outcome: 'failed', tokensBefore: 10, tokensAfter: 10, reason: 'truncated-summary' });
      expect(screen.getByText(/Il riassunto è stato troncato/)).toBeTruthy();
      cleanup();
      draw('rewrite:fallback', { reason: 'truncated-result', version: 2 });
      expect(screen.getByText(/La riscrittura è stata troncata/)).toBeTruthy();
      cleanup();
      draw('rewrite:fallback', { reason: 'timeout', version: 2 });
      expect(screen.getByText('timeout')).toBeTruthy();
    } finally { cleanup(); await i18n.changeLanguage('en'); }
  });

  it('says nothing about a cache rewrite when the check carries none', () => {
    draw('compactor:check', { outcome: 'compacted', modelId: 'm', estimatedTokens: 950, promptCache: 'protected' });
    expect(screen.queryByText('cache rewrite')).toBeNull();
  });

  it('shows an error message and values with no words as they are', () => {
    draw('compactor:step', { id: 'newer-policy', outcome: 'brand-new', tokensBefore: 1, tokensAfter: 1, reason: 'Request failed: 500 common.trace' });
    expect(screen.getByText('COMPACTOR newer-policy')).toBeTruthy();
    expect(screen.getByText('brand-new')).toBeTruthy();
    expect(screen.getByText('Request failed: 500 common.trace')).toBeTruthy();
  });
});

// ROUT-855: nothing in the trace hides text or values behind a toggle.
describe('TraceEntryRenderer — nothing folded (ROUT-855)', () => {
  const long = 'x'.repeat(5000);
  const entries = [
    { message: 'model:prompt', details: { modelId: 'm', prompt: long } },
    { message: 'model:thinking', details: { text: long } },
    { message: 'model:request', details: { modelId: 'm', provider: 'openai', stream: true, messageCount: 2, maxTokens: 10, temperature: 0.2 }, content: { messages: [{ role: 'user', content: 'hi' }] } },
    { message: 'model:success', details: { modelId: 'm', inputTokens: 5, cachedInputTokens: 0, outputTokens: 7, latencyMs: 90, ttftMs: 40, tokensPerSec: 12, inputCostUsd: 0.1, outputCostUsd: 0.2, totalCostUsd: 0.3, inputPerMillion: 1, outputPerMillion: 2 }, content: { responseText: 'ok', responseJSON: { a: 1 } } },
    { message: 'router:intake', details: { model: 'm', messageCount: 1, routerId: 'r', excludedByLimits: [] } },
    { message: 'pii:evaluated', details: { entities: ['EMAIL'], scanned: 1 } },
    { message: 'guardrail:injected', details: { target: 'request', rules: [{ rule: 'r1' }], chars: 4 }, content: { injection: 'inject me' } },
    { message: 'content:returned', details: { a: 1 }, content: { body: { choices: [{ message: { content: 'hello' } }] } } },
    { message: 'content:preprocessed', details: { a: 1 } },
    { message: 'weird:unknown', details: { foo: { nested: true } } },
  ];

  it('renders no <details> and no toggle for any entry type', () => {
    const { container } = render(<>{entries.map((e, i) => <TraceEntryRenderer key={i} entry={e} />)}</>);
    expect(container.querySelector('details, summary, [aria-expanded]:not([data-captured-toggle])')).toBeNull();
  });

  it('shows the full long text and the labelled values', () => {
    render(<>{entries.map((e, i) => <TraceEntryRenderer key={i} entry={e} />)}</>);
    expect(screen.getAllByLabelText(/model:prompt|model:thinking/).every(el => el.textContent === long)).toBe(true);
    expect(screen.getByText('inject me')).toBeTruthy();
    expect(screen.getByText('Price per million'.replace('Price per million', 'Input price per million'))).toBeTruthy();
    expect(screen.getByText('Cache read tokens')).toBeTruthy();
    expect(screen.getByText('{"nested":true}')).toBeTruthy();
  });

  it('shows no empty block for an unknown entry without details', () => {
    const { container } = render(<TraceEntryRenderer entry={{ message: 'weird:none' }} />);
    expect(container.querySelector('.trace-block, pre')).toBeNull();
  });
});

describe('TraceEntryRenderer — quota-reserve (ROUT-573)', () => {
  it('shows source, stale, window, remaining and extra cost of a demoted model; no data for the other', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'policy:result:quota-reserve',
        details: { routing: [
          { model: 'anthropic/sonnet', point: 0.5, quota_source: 'declared', stale: true, window: 'unified-7d', remainingPercent: 10, reservePercent: 20, priority: false, demoted: true, extraCostPerMillion: 18 },
          { model: 'openai/gpt', point: 0.5 },
        ] },
      }} />
    );
    expect(screen.getByText('Quota reserve policy')).toBeTruthy(); // box title = the policy name (ROUT-918)
    expect(screen.getByText('anthropic/sonnet')).toBeTruthy();
    expect(screen.getByText('moved last')).toBeTruthy();
    expect(screen.getByText('expired value')).toBeTruthy();
    expect(screen.getByText('Declared')).toBeTruthy();
    expect(screen.getByText('Weekly (7 days)')).toBeTruthy();
    expect(screen.queryByText('unified-7d')).toBeNull();
    expect(screen.getByText('10 %')).toBeTruthy();
    expect(screen.getByText('18 USD')).toBeTruthy();
    expect(screen.getByText('No quota data')).toBeTruthy();
  });

  it('shows price unknown instead of zero, and the demotes entry', () => {
    render(
      <TraceEntryRenderer entry={{ message: 'policy:result:quota-reserve', details: { routing: [{ model: 'm', quota_source: 'measured', window: 'monthly', remainingPercent: 5, reservePercent: 20, demoted: true, extraCostPerMillion: null }] } }} />
    );
    expect(screen.getByText('price unknown')).toBeTruthy();
    expect(screen.getByText('Monthly')).toBeTruthy();
    cleanup();
    render(<TraceEntryRenderer entry={{ message: 'router:demotes', details: { demoted: { m: ['quota-reserve'] } } }} />);
    expect(screen.getByText('Models moved last')).toBeTruthy();
    expect(screen.getByText(/Quota reserve policy/)).toBeTruthy();
  });
});

describe('TraceEntryRenderer — router:fallback (ROUT-1066)', () => {
  const entry = (details: Record<string, unknown>) => ({ message: 'router:fallback', details });
  const base = { strategy: 'next-best', model: 'anthropic/claude-sonnet', reason: 'HTTP 429' };
  const box = (details: Record<string, unknown>) => {
    const { container } = render(<TraceEntryRenderer entry={entry({ ...base, ...details })} />);
    return container.textContent ?? '';
  };
  afterEach(() => cleanup());

  it.each([
    ['next', 'Try the next model'],
    ['abort', 'Stop here'],
    ['exhausted', 'No other model to try'],
    ['retry', 'Retry the same model'],
  ])('says in words what happens after the failure (%s), with no raw key', (action, words) => {
    const text = box({ action });
    expect(text).toContain(words);
    expect(text).toContain('anthropic/claude-sonnet');
    expect(text).toContain('HTTP 429');
    expect(text).toContain('Next best model');
    expect(text).not.toMatch(/router:fallback|quotaModel|next-best|common\.trace|profiles\.form/);
  });

  it('the quota badge appears only when the trace says the next model draws on a quota', () => {
    expect(box({ action: 'next', quotaModel: true })).toContain('Fallback onto a quota model');
    cleanup();
    expect(box({ action: 'next', quotaModel: false })).not.toContain('quota');
    cleanup();
    expect(box({ action: 'next' })).not.toContain('quota');
  });

  it('a retry shows its number and wait; a reason with no detail reads «not specified»', () => {
    const text = box({ action: 'retry', strategy: 'retry-after-cooldown', retry: 2, waitMs: 2000, reason: 'error' });
    expect(text).toContain('Retry after cooldown');
    expect(text).toContain('2000 ms');
    expect(text).toContain('not specified');
    expect(text).toMatch(/Retry number\s*2/);
  });

  it('names the paused connection, its reset date and limit; a skipped model reads as not called (ROUT-1034)', () => {
    const until = Date.UTC(2026, 11, 9, 3, 0);
    const pause = { connectionId: 'c1', connection: 'Anthropic Fabio', until, reason: 'provider-limit', window: 'unified-5h', origin: 'provider' };
    const skipped = box({ action: 'next', model: 'sonnet', reason: 'cooldown', skipped: true, pause });
    expect(skipped).toContain('Model skipped (not called)');
    expect(skipped).not.toContain('Failed model');
    expect(skipped).not.toContain('cooldown');
    expect(skipped).toContain('Anthropic Fabio');
    expect(skipped).toContain(`until ${new Date(until).toLocaleString()}`);
    expect(skipped).toContain('Provider limit');
    expect(skipped).not.toContain('common.trace');
    cleanup();
    const failed = box({ action: 'next', model: 'opus', reason: 'HTTP 429', pause });
    expect(failed).toContain('HTTP 429');
    expect(failed).toContain('Anthropic Fabio');
  });

  it('values written by another version are shown as they are, never as a translation key', () => {
    const text = box({ action: 'teleport', strategy: 'coin-toss' });
    expect(text).toContain('teleport');
    expect(text).toContain('coin-toss');
    expect(text).not.toContain('common.trace');
  });

  it('is translated, quota badge included', async () => {
    await i18n.changeLanguage('it');
    try {
      const text = box({ action: 'next', quotaModel: true });
      expect(text).toContain('Ripiego su modello a quota');
      expect(text).toContain('Passa al modello successivo');
      expect(text).toContain('Modello migliore successivo');
    } finally { cleanup(); await i18n.changeLanguage('en'); }
  });
});

describe('TraceEntryRenderer — compat thinking off (ROUT-1057)', () => {
  it('names the reason in words, never the raw key, and does not repeat a generic header', () => {
    render(<TraceEntryRenderer entry={{ message: 'compat:thinking-disabled', details: { modelId: 'deepseek/m', reason: 'upstream_400_retry' } }} />);
    expect(screen.getByText('Reasoning turned off')).toBeTruthy();
    expect(screen.getByText(/retried once with the reasoning mode off/)).toBeTruthy();
    expect(screen.queryByText('compat:thinking-disabled')).toBeNull();
    cleanup();
    render(<TraceEntryRenderer entry={{ message: 'compat:thinking-disabled', details: { modelId: 'deepseek/m', reason: 'missing_reasoning' } }} />);
    expect(screen.getByText(/has no reasoning to send back/)).toBeTruthy();
  });

  it('names the model, and shows an unknown reason as it is rather than a key (ROUT-1066)', () => {
    cleanup();
    const { container } = render(<TraceEntryRenderer entry={{ message: 'compat:thinking-disabled', details: { modelId: 'deepseek/m', reason: 'from_the_future' } }} />);
    expect(container.textContent).toContain('deepseek/m');
    expect(container.textContent).toContain('from_the_future');
    expect(container.textContent).not.toContain('common.trace');
  });
});

describe('TraceEntryRenderer — reasoning hide skipped (ROUT-1341)', () => {
  it('names the reason in words and the model, never the raw key', () => {
    const { container } = render(<TraceEntryRenderer entry={{ message: 'compat:reasoning-hide-skipped', details: { modelId: 'anthropic/m', reason: 'next_turn_needs_reasoning' } }} />);
    expect(screen.getByText('Reasoning not hidden')).toBeTruthy();
    expect(screen.getByText(/needs the reasoning blocks of this answer/)).toBeTruthy();
    expect(container.textContent).toContain('anthropic/m');
    expect(container.textContent).not.toContain('compat:reasoning-hide-skipped');
    cleanup();
  });
});

describe('TraceEntryRenderer — reasoning passback (ROUT-1046)', () => {
  it('shows model, turns and source in words, never the raw key', () => {
    cleanup();
    const { container } = render(<TraceEntryRenderer entry={{ message: 'compat:reasoning-passback', details: { modelId: 'ollama/qwen', source: 'gateway', turns: 2 } }} />);
    expect(screen.getByText('Reasoning sent back')).toBeTruthy();
    expect(container.textContent).toContain('ollama/qwen');
    expect(container.textContent).toContain('2');
    expect(container.textContent).toContain('gateway memory');
    expect(container.textContent).not.toContain('compat');
  });

  it('says why the reasoning was removed', () => {
    cleanup();
    const entry = (reason: string) => ({ message: 'compat:reasoning-removed', details: { modelId: 'ollama/llama', reason } });
    render(<TraceEntryRenderer entry={entry('model_not_thinking')} />);
    expect(screen.getByText('Reasoning removed')).toBeTruthy();
    expect(screen.getByText(/has no thinking/)).toBeTruthy();
    cleanup();
    render(<TraceEntryRenderer entry={entry('upstream_refused')} />);
    expect(screen.getByText(/retried once without it/)).toBeTruthy();
    cleanup();
  });
});

describe('TraceEntryRenderer — compat effort adjusted (ROUT-1129)', () => {
  const entry = (details: Record<string, unknown>) => ({ message: 'compat:effort-adjusted', details: { modelId: 'openai/gpt-6-luna', ...details } });

  it('shows model, asked and sent effort and the reason for tools_unsupported', () => {
    const { container } = render(<TraceEntryRenderer entry={entry({ reason: 'tools_unsupported', requested: 'high', sent: 'none' })} />);
    expect(screen.getByText('Effort adjusted')).toBeTruthy();
    expect(container.textContent).toContain('openai/gpt-6-luna');
    expect(container.textContent).toContain('high');
    expect(screen.getByText(/takes no reasoning effort in a request with tools/)).toBeTruthy();
    expect(screen.queryByText('compat:effort-adjusted')).toBeNull();
    expect(container.textContent).not.toContain('common.trace');
  });

  it('names the upstream_400_retry reason and shows a removed field in words', () => {
    cleanup();
    const { container } = render(<TraceEntryRenderer entry={entry({ reason: 'upstream_400_retry', requested: 'medium' })} />);
    expect(screen.getByText(/retried once with effort none/)).toBeTruthy();
    expect(container.textContent).toContain('field removed');
    expect(container.textContent).not.toContain('common.trace');
  });

  it('shows an unknown reason as it is, and renders nothing compat for a call without the entry', () => {
    cleanup();
    const { container } = render(<TraceEntryRenderer entry={entry({ reason: 'from_the_future' })} />);
    expect(container.textContent).toContain('from_the_future');
    cleanup();
    render(<TraceEntryRenderer entry={{ message: 'model:request', details: { modelId: 'a/b' } }} />);
    expect(screen.queryByText('Effort adjusted')).toBeNull();
    expect(screen.queryByText('Reasoning turned off')).toBeNull();
  });
});

describe('TraceEntryRenderer — quota models last (ROUT-1059)', () => {
  it('shows the model, its reason, and the demotion by quota models last', () => {
    render(<TraceEntryRenderer entry={{ message: 'router:quota-model', details: { model: 'claude', connection: 'conn-claude', reason: 'subscription' } }} />);
    expect(screen.getByText('claude')).toBeTruthy();
    expect(screen.getByText('Draws on a quota: subscription')).toBeTruthy();
    cleanup();
    render(<TraceEntryRenderer entry={{ message: 'router:demotes', details: { demoted: { claude: ['quota-last-resort'] } } }} />);
    expect(screen.getByText(/quota models last/)).toBeTruthy();
  });
});

describe('TraceEntryRenderer — quota model chosen (ROUT-1049)', () => {
  it.each([
    ['requested', 'the client named it'],
    ['tool-loop', 'kept for the tool steps of the task'],
    ['only-candidate', 'only model able to serve the request'],
    ['no-alternative', 'no other model available ahead of it'],
    ['ranked', 'ranked first by the router, “quota models last” is off'],
  ])('shows the model, the quota it draws on and the cause %s', (cause, text) => {
    render(<TraceEntryRenderer entry={{ message: 'router:quota-selected', details: { model: 'claude', connection: 'conn-claude', reason: 'subscription', cause } }} />);
    expect(screen.getByText('Quota model chosen')).toBeTruthy();
    expect(screen.getByText('claude')).toBeTruthy();
    expect(screen.getByText('Draws on a quota: subscription')).toBeTruthy();
    expect(screen.getByText(`Chosen because: ${text}`)).toBeTruthy();
    cleanup();
  });
});

describe('TraceEntryRenderer — ranking decision (ROUT-299)', () => {
  const recap = (decision: Record<string, unknown>) => render(
    <TraceEntryRenderer entry={{ message: 'router:recap', details: { rankingAlgorithm: 'decision-model', decision, final: [{ rank: 1, model: 'a', score: 1 }], policies: [] } }} />,
  );

  it('decided by the model: model, confidence and latency', () => {
    recap({ model: 'jev-latest', confidence: 0.97, latencyMs: 183, defaultApplied: false, attempts: [] });
    expect(screen.getByTestId('trace-ranking-decision').textContent).toMatch(/jev-latest.*97%.*183 ms/);
    cleanup();
  });

  it('model not asked: says so with the reason, no made-up confidence', () => {
    recap({ reason: 'skipped', code: 'no_signal', message: 'raw service words', defaultApplied: true, attempts: [], latencyMs: 0 });
    const text = screen.getByTestId('trace-ranking-decision').textContent ?? '';
    expect(text).toContain('was not asked (no policy tells the candidates apart)');
    expect(text).not.toContain('raw service words');
    expect(text).not.toContain('%');
    cleanup();
  });

  it('reserve took over: the attempts say which model failed (readable) and which answered', () => {
    recap({ model: 'b', confidence: 0.9, latencyMs: 80, defaultApplied: false, attempts: [
      { model: 'a', status: 'failed', reason: 'fetch failed', latencyMs: 10 }, { model: 'b', status: 'ok', latencyMs: 80 },
    ] });
    const text = screen.getByTestId('trace-ranking-decision-attempts').textContent ?? '';
    expect(text).toMatch(/a \(.*: service unreachable\) → b \(/);
    expect(text).not.toContain('fetch failed');
    cleanup();
  });

  it('default applied after a network error: no raw runtime message', () => {
    recap({ reason: 'unavailable', message: 'fetch failed', defaultApplied: true, attempts: [{ model: 'a', status: 'failed', reason: 'fetch failed', latencyMs: 5 }], latencyMs: 5 });
    expect(screen.getByTestId('trace-ranking-decision').textContent).not.toContain('fetch failed');
    cleanup();
  });
});

describe('TraceEntryRenderer — policy:result (ROUT-572)', () => {
  const entry = {
    message: 'policy:result:window-pacing', panel: 'response',
    details: {
      type: 'window-pacing', weight: 2,
      routing: [
        { model: 'sonnet', point: 0.9, contribution: 1.8, detail: { window: 'unified-7d', kind: 'weekly', expected: 0.5, used: 0.1, quota_source: 'declared', stale: true } },
      ],
      unscored: [{ model: 'local', reason: 'no_data' }],
    },
  };

  it('shows the facts of each candidate with translated labels, no raw keys and no JSON', () => {
    const { container } = render(<TraceEntryRenderer entry={entry as never} />);
    const text = container.textContent ?? '';
    expect(text).toContain('sonnet');
    expect(text).toContain('unified-7d');
    expect(text).toContain('50%');
    expect(text).toContain('10%');
    expect(text).toContain('Declared');
    expect(text).toMatch(/stale/i);
    expect(text).not.toContain('quota_source');
    expect(text).not.toContain('{');
  });

  it('lists the candidates the policy did not score, with the reason in words', () => {
    render(<TraceEntryRenderer entry={entry as never} />);
    const un = screen.getByTestId('policy-result-unscored');
    expect(un.textContent).toContain('local');
    expect(un.textContent).toContain('no quota data');
    expect(un.textContent).not.toContain('no_data');
  });

  it('keeps the extra fields of other policies (quota-first) and the demoted models visible', () => {
    const qf = {
      message: 'policy:result:quota-first', panel: 'response',
      details: {
        type: 'quota-first', weight: 1,
        routing: [{ model: 'free', point: 0.5, contribution: 0.5, quota_state: 'exhausted', quota_source: 'header', remaining: 0, limit: 100 }],
        demotes: ['free'],
      },
    };
    const { container } = render(<TraceEntryRenderer entry={qf as never} />);
    const text = container.textContent ?? '';
    expect(text).toContain('exhausted');
    expect(text).toContain('Response header');
    expect(text).toContain('Models moved last');
    expect(text).not.toContain('demotes');
    expect(text).not.toContain('contribution');
  });
});

describe('TraceEntryRenderer — decision model call entries (ROUT-299)', () => {
  it('decision:error: titled box, readable status and error, never the raw runtime message', () => {
    render(<TraceEntryRenderer entry={{ message: 'decision:error', details: { model: 'typesafe/jev-latest', latencyMs: 1, timedOut: false, error: 'fetch failed' } }} />);
    expect(screen.getByText('Decision model')).toBeTruthy();
    expect(screen.getByText('failed')).toBeTruthy();
    expect(screen.getByText('typesafe/jev-latest')).toBeTruthy();
    expect(screen.getByTestId('trace-decision-error').textContent).toBe('service unreachable');
    expect(document.body.textContent).not.toContain('fetch failed');
    expect(document.body.textContent).not.toContain('decision:error');
    expect(document.body.textContent).not.toContain('timedOut');
    cleanup();
  });

  it('decision:error after a timeout: the badge says "too slow", no raw abort message', () => {
    render(<TraceEntryRenderer entry={{ message: 'decision:error', details: { model: 'm', latencyMs: 500, timedOut: true, code: 'timeout', error: 'The operation was aborted due to timeout' } }} />);
    expect(screen.getByText('too slow')).toBeTruthy();
    expect(screen.queryByTestId('trace-decision-error')).toBeNull();
    expect(document.body.textContent).not.toContain('aborted');
    cleanup();
  });

  it('decision:error answered by the provider: the cause in words, the provider text labelled as its answer', () => {
    render(<TraceEntryRenderer entry={{ message: 'decision:error', details: { model: 'm', latencyMs: 30, timedOut: false, code: 'upstream_error', error: 'HTTP 401: invalid api key' } }} />);
    expect(screen.getByTestId('trace-decision-error').textContent).toBe('the provider answered with an error');
    expect(document.body.textContent).toContain('Provider answer HTTP 401: invalid api key');
    cleanup();
  });

  it('decision:ok: model, latency and tokens, no error line', () => {
    render(<TraceEntryRenderer entry={{ message: 'decision:ok', details: { model: 'typesafe/jev-latest', latencyMs: 183, inputTokens: 420, outputTokens: 3 } }} />);
    expect(screen.getByText('answered')).toBeTruthy();
    expect(document.body.textContent).toContain('183 ms');
    expect(document.body.textContent).toContain('420');
    expect(screen.queryByTestId('trace-decision-error')).toBeNull();
    cleanup();
  });
});

// Two routing calls to the same model in one request (ROUT-1000): each says what it decided for, in words, in every language.
describe('TraceEntryRenderer — routing call purpose (ROUT-1000)', () => {
  it('model:request names the purpose with its label, not the raw key', () => {
    render(<TraceEntryRenderer entry={{ message: 'model:request', details: { model: 'small', callType: 'routing', maxTokens: 40, purpose: 'call-config' } }} />);
    expect(document.body.textContent).toContain('Routing call');
    expect(document.body.textContent).toContain('Call configuration');
    expect(document.body.textContent).not.toContain('call-config');
    cleanup();
  });

  it('decision:ok names the purpose of the decision call', () => {
    render(<TraceEntryRenderer entry={{ message: 'decision:ok', details: { model: 'typesafe/jev-latest', latencyMs: 183, inputTokens: 420, outputTokens: 40, purpose: 'ranking' } }} />);
    expect(document.body.textContent).toContain('Decision-model ranking');
    cleanup();
  });

  it('in Italian every purpose is translated', async () => {
    await i18n.changeLanguage('it');
    try {
      for (const [purpose, label] of [['llm', 'Routing AI'], ['decision', 'Decisione'], ['call-config', 'Configurazione della chiamata'], ['ranking', 'Classifica con modello decisionale']]) {
        render(<TraceEntryRenderer entry={{ message: 'model:success', details: { model: 'small', purpose } }} />);
        expect(document.body.textContent).toContain(`Chiamata di routing ${label}`);
        cleanup();
      }
    } finally { cleanup(); await i18n.changeLanguage('en'); }
  });
});

// Return 2 of the Test (26/11): in the Italian dashboard no English text of the service may reach the operator.
describe('TraceEntryRenderer — decision causes in Italian (ROUT-299)', () => {
  const recap = (decision: Record<string, unknown>) => render(
    <TraceEntryRenderer entry={{ message: 'router:recap', details: { rankingAlgorithm: 'decision-model', decision, final: [{ rank: 1, model: 'a', score: 1 }], policies: [] } }} />,
  );
  const inItalian = async (fn: () => void) => {
    await i18n.changeLanguage('it');
    try { fn(); } finally { cleanup(); await i18n.changeLanguage('en'); }
  };

  it('timeout: the recap and the attempts say it in Italian', () => inItalian(() => {
    recap({ reason: 'unavailable', code: 'timeout', message: 'The operation was aborted due to timeout', defaultApplied: true, latencyMs: 501,
      attempts: [{ model: 'typesafe/jev-latest', status: 'timeout', code: 'timeout', latencyMs: 501 }] });
    const text = screen.getByTestId('trace-ranking-decision').textContent ?? '';
    expect(text).toContain("Applicato l'algoritmo predefinito: il modello decisionale non ha risposto (tempo scaduto)");
    expect(screen.getByTestId('trace-ranking-decision-attempts').textContent).toContain('typesafe/jev-latest (troppo lento)');
    expect(text).not.toMatch(/aborted|timeout/);
  }));

  it('timeout of a record without code: still Italian', () => inItalian(() => {
    recap({ reason: 'unavailable', message: 'The operation was aborted due to timeout', defaultApplied: true, latencyMs: 501, attempts: [] });
    expect(screen.getByTestId('trace-ranking-decision').textContent).toContain('non ha risposto (tempo scaduto)');
  }));

  it('decision:error box after a timeout: only "troppo lento"', () => inItalian(() => {
    render(<TraceEntryRenderer entry={{ message: 'decision:error', details: { model: 'm', latencyMs: 500, timedOut: true, code: 'timeout', error: 'The operation was aborted due to timeout' } }} />);
    expect(screen.getByText('troppo lento')).toBeTruthy();
    expect(document.body.textContent).not.toContain('aborted');
  }));

  it.each([
    ['skipped', 'no_signal', 'non è stato interpellato (nessuna policy distingue i candidati)'],
    ['skipped', 'few_candidates', 'non è stato interpellato (meno di due candidati, niente da arbitrare)'],
    ['skipped', 'too_many_candidates', 'non è stato interpellato (più di 10 candidati)'],
    ['unavailable', 'no_model', 'non ha risposto (nessun modello decisionale configurato)'],
    ['unavailable', 'not_found', 'non ha risposto (modello non trovato)'],
    ['unavailable', 'not_decision_model', 'non ha risposto (il modello non è un modello decisionale)'],
    ['unavailable', 'privacy_ineligible', 'non ha risposto (escluso dai requisiti di privacy)'],
    ['unavailable', 'unreachable', 'non ha risposto (servizio non raggiungibile)'],
    ['unavailable', 'upstream_error', 'non ha risposto (il provider ha risposto con un errore)'],
    ['unavailable', 'unusable_answer', 'non ha risposto (risposta non utilizzabile)'],
  ])('%s / %s: Italian text, never the service message', (reason, code, expected) => inItalian(() => {
    recap({ reason, code, max: 10, message: 'english words from the service', defaultApplied: true, attempts: [], latencyMs: 0 });
    const text = screen.getByTestId('trace-ranking-decision').textContent ?? '';
    expect(text).toContain(expected);
    expect(text).not.toContain('english words');
  }));

  it('attempts: every skipped or failed cause in Italian', () => inItalian(() => {
    recap({ reason: 'unavailable', code: 'unusable_answer', message: 'x', defaultApplied: true, latencyMs: 9, attempts: [
      { model: 'a', status: 'skipped', code: 'not_found', reason: 'model a not found', latencyMs: 0 },
      { model: 'b', status: 'skipped', code: 'privacy_ineligible', reason: 'privacy_ineligible: b (retention)', latencyMs: 0 },
      { model: 'c', status: 'failed', code: 'upstream_error', reason: 'HTTP 500', latencyMs: 4 },
      { model: 'd', status: 'failed', code: 'unusable_answer', reason: 'unusable answer (a pair has no choice)', latencyMs: 5 },
    ] });
    const text = screen.getByTestId('trace-ranking-decision-attempts').textContent ?? '';
    expect(text).toContain('a (saltato: modello non trovato)');
    expect(text).toContain('b (saltato: escluso dai requisiti di privacy)');
    expect(text).toContain('c (fallito: il provider ha risposto con un errore)');
    expect(text).toContain('d (fallito: risposta non utilizzabile)');
    expect(text).not.toMatch(/not found|unusable answer|HTTP 500|privacy_ineligible/);
  }));
});

describe('TraceEntryRenderer — decision-policy:result (ROUT-896)', () => {
  it('shows the model, confidence against threshold and the intent, never raw JSON', () => {
    render(<TraceEntryRenderer entry={{ message: 'decision-policy:result', details: { mode: 'intents', model: 'typesafe/jev', intent: 'customer_support', confidence: 0.81, minConfidence: 0.6, kept: ['openai/gpt-4o'], latencyMs: 412, intents: [{ intent: 'customer_support', probability: 0.81 }, { intent: 'sales', probability: 0.1 }], noneProbability: 0.09 } }} />);
    expect(screen.getByText('Decision policy')).toBeTruthy();
    expect(screen.getByText('Intents')).toBeTruthy();
    expect(screen.getByText('typesafe/jev')).toBeTruthy();
    expect(screen.getByText('81% / 60%')).toBeTruthy();
    expect(screen.getAllByText('customer_support')).toHaveLength(2);
    expect(screen.getByText('openai/gpt-4o')).toBeTruthy();
    expect(screen.queryByText(/"confidence"/)).toBeNull();
  });

  it('an abstained decision lists every candidate as not scored, with the abstention reason in words and no point', () => {
    render(<TraceEntryRenderer entry={{ message: 'policy:result:decision', panel: 'response', details: { type: 'decision', weight: 1, routing: [], unscored: [{ model: 'a', reason: 'no_intent' }, { model: 'b', reason: 'uncertain' }] } }} />);
    const un = screen.getByTestId('policy-result-unscored');
    expect(un.textContent).toContain('Not scored by this policy');
    expect(un.textContent).toContain('The request fits no intent.');
    expect(un.textContent).toContain('Too uncertain.');
    expect(un.textContent).not.toContain('no_intent');
    expect(screen.queryByTestId('policy-result-row')).toBeNull();
  });

  it('labels score and confidence of a decision row, confidence as a percentage', () => {
    render(<TraceEntryRenderer entry={{ message: 'policy:result:decision', details: { type: 'decision', routing: [{ model: 'm', point: 1, score: 8, confidence: 0.6 }] } }} />);
    expect(screen.getByText('Score')).toBeTruthy();
    expect(screen.getByText('Confidence')).toBeTruthy();
    expect(screen.getByText('60%')).toBeTruthy();
    expect(screen.queryByText('confidence')).toBeNull();
  });

  it('says in words why the policy abstained, and the attempts of the decision model', () => {
    render(<TraceEntryRenderer entry={{ message: 'decision-policy:result', details: { abstained: true, reason: 'uncertain', message: 'confidence 0.4 below 0.6', model: 'typesafe/jev', confidence: 0.4, minConfidence: 0.6, attempts: [{ model: 'typesafe/jev', status: 'ok' }] } }} />);
    expect(screen.getByTestId('trace-decision-policy-reason').textContent).toBe('Too uncertain.');
    expect(screen.getByText('Not decided')).toBeTruthy();
    expect(screen.getByTestId('trace-decision-policy-attempts').textContent).toContain('typesafe/jev');
  });

  it('an unreachable decision model is named as such, not with the raw runtime message', () => {
    render(<TraceEntryRenderer entry={{ message: 'decision-policy:result', details: { abstained: true, reason: 'unavailable', message: 'fetch failed ECONNREFUSED 10.0.0.1:443', attempts: [] } }} />);
    expect(screen.getByTestId('trace-decision-policy-reason').textContent).toBe('The decision model is not reachable or did not answer in time.');
    expect(screen.queryByText(/ECONNREFUSED/)).toBeNull();
  });

  it('a skipped evaluation says the policy does not apply', () => {
    render(<TraceEntryRenderer entry={{ message: 'decision-policy:result', details: { abstained: true, reason: 'skipped', message: 'fewer than two candidates' } }} />);
    expect(screen.getByTestId('trace-decision-policy-reason').textContent).toBe('The policy does not apply to this request.');
  });
});

describe('TraceEntryRenderer — a recap nobody scored (ROUT-996)', () => {
  const details = { final: [{ rank: 1, model: 'a/b', score: 0.5 }, { rank: 2, model: 'c/d', score: 0.5 }], policies: [{ type: 'decision', weight: 1, winner: null, scores: [] }] };

  it('lists the order with no number, and says so in the ranking and in the policy card', () => {
    render(<TraceEntryRenderer entry={{ message: 'router:recap', details: { ...details, noScore: true } }} />);
    expect(screen.getByText('c/d')).toBeTruthy();
    expect(screen.queryByText('0.500')).toBeNull();
    expect(screen.getByText('No policy gave a score: the order is not an assessment.')).toBeTruthy();
    expect(screen.getByText('No score')).toBeTruthy();
  });

  it('keeps the numbers when the flag is absent (calls recorded before)', () => {
    render(<TraceEntryRenderer entry={{ message: 'router:recap', details }} />);
    expect(screen.getAllByText('0.500')).toHaveLength(2);
    expect(screen.queryByText('No policy gave a score: the order is not an assessment.')).toBeNull();
  });
});

describe('TraceEntryRenderer — policy names (ROUT-918)', () => {
  it('the policy:result panel title is the policy name from the one label key; an unknown type shows its id', () => {
    render(<TraceEntryRenderer entry={{ message: 'policy:result:decision', panel: 'response', details: { type: 'decision', weight: 1, routing: [] } }} />);
    expect(screen.getByText('Decision policy')).toBeTruthy();
    cleanup();
    render(<TraceEntryRenderer entry={{ message: 'policy:result:custom-policy', panel: 'response', details: { type: 'custom-policy', weight: 1, routing: [] } }} />);
    expect(screen.getByText('custom-policy')).toBeTruthy();
  });
});

describe('TraceEntryRenderer — router of a candidate entry (ROUT-945)', () => {
  it('shows the candidate router name, never its id', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'pii:scrubbed',
        panel: 'request',
        details: {},
        router: { id: 'rtr_c0ffee', name: 'Candidate EU' },
      }} />
    );
    expect(screen.getByText('Candidate EU')).toBeTruthy();
    expect(screen.getByText(i18n.t('usage.record.fields.router'))).toBeTruthy();
    expect(screen.queryByText(/rtr_c0ffee/)).toBeNull();
  });

  it('shows no router line for an entry without router', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'pii:scrubbed',
        panel: 'request',
        details: {},
      }} />
    );
    expect(screen.queryByText(i18n.t('usage.record.fields.router'))).toBeNull();
  });
});

// One source of the names: rule types, sides and PII entities read the Security tab keys (ROUT-891).
describe('TraceEntryRenderer — names of rules, sides and PII entities', () => {
  it('shows a model-backed rule as type · model, its sides once, and a single inject pill', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'guardrail:evaluated',
        panel: 'request',
        details: { target: 'request', rules: [{ rule: 'topic:gpt-x', outcome: 'triggered', target: 'both', injects: true }] },
      }} />
    );
    expect(screen.getByText('Topic · gpt-x')).toBeTruthy();
    expect(screen.getByText('Request, Response')).toBeTruthy();
    expect(screen.getAllByText('injects')).toHaveLength(1);
  });

  it('shows no side pill when the target is missing, and one inject pill', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'guardrail:evaluated',
        panel: 'request',
        details: { target: 'request', rules: [{ rule: 'regex', outcome: 'passed', injects: true }] },
      }} />
    );
    expect(screen.getByText('Regex')).toBeTruthy();
    expect(screen.queryByText('Request')).toBeNull();
    expect(screen.queryByText('Response')).toBeNull();
    expect(screen.getAllByText('injects')).toHaveLength(1);
  });

  it('names the type in a reason and leaves the rest of the text as it is', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'guardrail:evaluated',
        panel: 'request',
        details: { target: 'request', rules: [
          { rule: 'regex', outcome: 'triggered', reason: 'regex:a+; topic:score=0.90' },
          { rule: 'regex', outcome: 'skipped', reason: 'disabled' },
        ] },
      }} />
    );
    expect(screen.getByText('Regex: a+; Topic: score=0.90')).toBeTruthy();
    expect(screen.getByText('disabled')).toBeTruthy();
  });

  it('keeps an unknown rule type as it is', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'guardrail:evaluated',
        panel: 'request',
        details: { target: 'request', rules: [{ rule: 'custom-thing', outcome: 'passed' }] },
      }} />
    );
    expect(screen.getByText('custom-thing')).toBeTruthy();
  });

  it('names PII entities, counts them by id, and keeps an unknown entity as it is', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'pii:evaluated',
        panel: 'request',
        details: { target: 'request', entities: ['CREDIT_CARD', 'CUSTOM_ID'], redacted: ['CREDIT_CARD'], counts: { CREDIT_CARD: 2 } },
      }} />
    );
    expect(screen.getByText('Credit card ×2')).toBeTruthy();
    expect(screen.getByText('CUSTOM_ID')).toBeTruthy();
    expect(screen.queryByText('CREDIT_CARD ×2')).toBeNull();
  });
});

// The payload a real blocked request writes (service run, ROUT-891): the rule carries its type, its reason names it too.
describe('TraceEntryRenderer — real guardrail trace of a blocked request', () => {
  it('names the rule in the triggered card and in the evaluated row', () => {
    const evaluated = { panel: 'request', message: 'guardrail:evaluated', details: { target: 'request', rules: [{ rule: 'regex', outcome: 'triggered', reason: 'regex:competitor', index: 0, type: 'regex', target: 'request', ms: 1 }] } };
    const triggered = { panel: 'request', message: 'guardrail:triggered', details: { rule: 'regex:competitor', target: 'request', block: true, log: true, blockMessage: 'This request was blocked by content guardrails.' } };
    render(<><TraceEntryRenderer entry={evaluated as never} /><TraceEntryRenderer entry={triggered as never} /></>);
    // Shown twice: as the reason of the evaluated row and as the rule of the triggered card.
    expect(screen.getAllByText('Regex: competitor')).toHaveLength(2);
    // Two renders: the evaluated row names the rule type alone; the triggered card keeps the full reason.
    expect(screen.getAllByText('Regex').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Request').length).toBeGreaterThan(0);
    expect(screen.queryByText('regex:competitor')).toBeNull();
  });
});

describe('TraceEntryRenderer — text a guardrail checked (RLY-644)', () => {
  it('words the scope of each row and the missing text; a trace without scope draws no label', () => {
    render(<TraceEntryRenderer entry={{ panel: 'request', message: 'guardrail:evaluated', details: { target: 'request', rules: [
      { rule: 'injection', outcome: 'passed', scope: 'conversation' },
      { rule: 'regex:x', outcome: 'skipped', reason: 'no-text', scope: 'user' },
      { rule: 'regex:y', outcome: 'passed' },
    ] } } as never} />);
    expect(screen.getByText('The whole conversation')).toBeInTheDocument();
    expect(screen.getByText("The user's text only")).toBeInTheDocument();
    expect(screen.getByText('No text to check')).toBeInTheDocument();
    expect(screen.queryByText('All new text')).toBeNull();
  });
});

describe('TraceEntryRenderer — decision:ok cost (ROUT-246)', () => {
  it('shows a dash when the cost is null (price not tracked), not a missing row', () => {
    const { container } = render(
      <TraceEntryRenderer entry={{
        message: 'decision:ok',
        panel: 'router-response',
        details: { model: 'jev', latencyMs: 812, totalCostUsd: null },
      }} />
    );
    expect(container.textContent).toContain('—');
    cleanup();
  });

  it('shows zero and a real cost as values', () => {
    const { container } = render(
      <TraceEntryRenderer entry={{
        message: 'decision:ok',
        panel: 'router-response',
        details: { model: 'jev', totalCostUsd: 0.000011 },
      }} />
    );
    expect(container.textContent).toContain('$0.000011');
    expect(container.textContent).toContain('$0.000011');
    expect(container.textContent).not.toContain('—');
    cleanup();
  });

  it('shows nothing for an absent cost key', () => {
    const { container } = render(
      <TraceEntryRenderer entry={{
        message: 'decision:ok',
        panel: 'router-response',
        details: { model: 'jev', latencyMs: 812 },
      }} />
    );
    expect(container.textContent).not.toContain('—');
    cleanup();
  });
});

describe('TraceEntryRenderer — tool loop events (ROUT-1030, ROUT-1075)', () => {
  const task = 'a1b2c3d4e5f6';
  const show = (message: string, details: Record<string, unknown>) =>
    render(<TraceEntryRenderer entry={{ message, panel: 'router-response', details }} />);

  it('says the task kept its model, in a sentence with the fingerprint instead of the raw note and list', () => {
    const { container } = show('router:result', { note: 'tool_loop_model_kept', task, final: [{ model: 'openai/c', weight: 1, hasPrompt: false }, { model: 'openai/a', weight: 0.5, hasPrompt: false }] });
    expect(screen.getByTestId('trace-tool-loop').textContent).toBe('The step stays on openai/c.');
    expect(container.textContent).toContain('Same model during tool use');
    expect(container.textContent).toContain(`Task fingerprint ${task}`);
    expect(container.textContent).not.toContain('openai/a');
    expect(container.textContent).not.toContain('tool_loop_model_kept');
    cleanup();
  });

  it.each([
    [{ note: 'released', reason: 'no_memory', task }, 'No model remembered for the task (nothing saved, or unused for over 1 hour): routed again.'],
    [{ note: 'released', reason: 'not_eligible', model: 'openai/b', task }, 'openai/b cannot serve (removed, or excluded by privacy, resilience, limits or the price ceiling): routed again.'],
    [{ note: 'released', reason: 'no_anchor' }, 'The user message that opens the task is missing: nothing is remembered.'],
    [{ note: 'fallback', reason: 'error', pinned: 'openai/a', served: 'openai/c', task }, 'openai/a failed; openai/c answered and keeps the task.'],
    [{ note: 'pinned_failed', reason: 'error', pinned: 'openai/a', task }, 'openai/a returned an error.'],
    [{ note: 'pinned_failed', reason: 'budget', pinned: 'openai/a', task }, 'openai/a is over its budget.'],
  ])('router:tool-loop %j reads as a sentence, without the event name or raw keys', (details, sentence) => {
    const { container } = show('router:tool-loop', details);
    expect(screen.getByTestId('trace-tool-loop').textContent).toBe(sentence);
    expect(container.textContent).not.toMatch(/router:tool-loop|no_memory|not_eligible|no_anchor|pinned_failed/);
    expect(container.textContent?.includes('Task fingerprint')).toBe('task' in details);
    cleanup();
  });

  it('a note or reason with no words yet keeps the generic facts', () => {
    const { container } = show('router:tool-loop', { note: 'released', reason: 'brand_new' });
    expect(screen.queryByTestId('trace-tool-loop')).toBeNull();
    expect(container.textContent).toContain('router:tool-loop');
    expect(container.textContent).toContain('brand_new');
    cleanup();
  });
});

describe('TraceEntryRenderer — cache affinity events (ROUT-1214)', () => {
  const show = (message: string, details: Record<string, unknown>) =>
    render(<TraceEntryRenderer entry={{ message, panel: 'router-response', details }} />);

  it('says the conversation stays on its model, and which policies were not asked', () => {
    const { container } = show('router:cache-affinity', { note: 'kept', model: 'anthropic/a', skippedPolicies: ['llm', 'decision'] });
    expect(screen.getByTestId('trace-cache-affinity').textContent).toBe('The conversation stays on anthropic/a, the model that served the previous turn. Not asked, to keep it: AI routing policy, Decision policy.');
    expect(container.textContent).not.toMatch(/router:cache-affinity|skippedPolicies|kept/);
    cleanup();
  });

  it('no policy to skip: only the first sentence', () => {
    show('router:cache-affinity', { note: 'kept', model: 'anthropic/a', skippedPolicies: [] });
    expect(screen.getByTestId('trace-cache-affinity').textContent).toBe('The conversation stays on anthropic/a, the model that served the previous turn.');
    cleanup();
  });

  it('the result entry says no model was asked to decide, instead of the raw note', () => {
    const { container } = show('router:result', { note: 'cache_affinity_kept', final: [{ model: 'anthropic/a', weight: 2 }, { model: 'anthropic/b', weight: 1 }] });
    expect(screen.getByTestId('trace-cache-affinity').textContent).toBe('The conversation stays on anthropic/a: no model was asked to decide.');
    expect(container.textContent).not.toContain('cache_affinity_kept');
    cleanup();
  });

  it.each([
    ['limit', {}, 'anthropic/a has reached a limit, so the conversation is routed again.'],
    ['privacy', {}, 'anthropic/a does not meet the privacy requirements, so the conversation is routed again.'],
    ['resilience', {}, 'anthropic/a is cooling down or its connection is failing, so the conversation is routed again.'],
    ['excluded_by_policy', {}, 'A policy excluded anthropic/a, so the conversation is routed again.'],
    ['model_unavailable', {}, 'anthropic/a is no longer available to this router, so the conversation is routed again.'],
    ['client_model', {}, 'The client asked for another model than anthropic/a, so the conversation is routed again.'],
    ['demoted', { policies: ['health'] }, 'Health policy moved anthropic/a to the end, so the conversation is routed again.'],
  ])('released for %s reads as a sentence', (reason, extra, sentence) => {
    const { container } = show('router:cache-affinity', { note: 'released', reason, model: 'anthropic/a', ...extra });
    expect(screen.getByTestId('trace-cache-affinity').textContent).toBe(sentence);
    expect(container.textContent).not.toMatch(/excluded_by_policy|model_unavailable|client_model|released/);
    cleanup();
  });

  it.each([
    ['no_identity', 'No conversation could be recognised: no model is kept.'],
    ['no_state', 'No previous turn is remembered (first turn, over 1 hour, or compacted history): no model is kept.'],
  ])('not applied for %s', (reason, sentence) => {
    show('router:cache-affinity', { note: 'not_applied', reason });
    expect(screen.getByTestId('trace-cache-affinity').textContent).toBe(sentence);
    cleanup();
  });

  it('a reason with no words yet keeps the generic facts', () => {
    const { container } = show('router:cache-affinity', { note: 'released', reason: 'brand_new', model: 'x' });
    expect(screen.queryByTestId('trace-cache-affinity')).toBeNull();
    expect(container.textContent).toContain('brand_new');
    cleanup();
  });

  it('the inertia policy result says why it abstained instead of the raw reason', () => {
    const { container } = show('policy:result:inertia', { type: 'inertia', weight: 1, routing: [{ model: 'anthropic/a', point: 0.5, contribution: 0.5, detail: { reason: 'no_cache' } }] });
    expect(container.textContent).toContain('Prompt cache');
    expect(container.textContent).toContain('No valid cache: the policy abstained');
    expect(container.textContent).not.toContain('no_cache');
    cleanup();
  });

  it('labels every fact of the inertia detail (ROUT-1263): no raw key left', () => {
    const detail = { cachedModel: 'anthropic/a', cacheAgeSeconds: 42, ttlSeconds: 300, contextTokens: 120000, strength: 0.6, unpaidRewrite: 0.25, rewriteCost: 0.0123, expectedSaving: 0.004, switchWorthwhile: false };
    const { container } = show('policy:result:inertia', { type: 'inertia', weight: 1, routing: [{ model: 'openai/b', point: 0.2, contribution: 0.2, detail }], demotes: ['openai/b'] });
    const text = container.textContent ?? '';
    for (const label of ['Cached model', 'anthropic/a', 'Cache age', '42.00s', 'Cache duration', '5.0m', 'Cached context (tokens)', '120,000', 'Strength', '60%', 'Rewrite not repaid', '25%', 'Cost of rewriting the context', '$0.0123', 'Expected saving', '$0.004', 'Switch worth it', 'no']) {
      expect(text).toContain(label);
    }
    for (const raw of [...Object.keys(detail), 'demotes']) expect(text).not.toContain(raw);
    expect(text).toContain('Models moved last');
    cleanup();
  });
});

describe('TraceEntryRenderer — accessory requests (ROUT-1110)', () => {
  it.each([
    ['header', 'The client declared it with its request class header.'],
    ['signature', 'Recognised by the opening of its system prompt.'],
  ])('says the kind and how it was recognised (%s), without raw details', (via, text) => {
    cleanup();
    const { container } = render(<TraceEntryRenderer entry={{ panel: 'router-request', message: 'request:auxiliary', details: { kind: 'classifier', via } }} />);
    expect(screen.getByTestId('trace-auxiliary').textContent).toBe(text);
    expect(container.textContent).toContain('Classifier');
    expect(container.textContent).not.toContain('"via"');
  });

  it('says why semantic intent stayed out', () => {
    cleanup();
    render(<TraceEntryRenderer entry={{ panel: 'router-response', message: 'policy:semantic-intent:abstained', details: { reason: 'accessory_request', kind: 'title' } }} />);
    expect(screen.getByTestId('trace-auxiliary-abstained').textContent).toContain('is not sent to a model');
  });
});

describe('TraceEntryRenderer — prompt cache (ROUT-1068)', () => {
  const draw = (message: string, details: Record<string, unknown>) =>
    render(<TraceEntryRenderer entry={{ message, panel: 'request', details }} />);

  it('shows how many messages went out as before', () => {
    draw('optimizer:cache', { mode: 'protected', reusedMessages: 6, newMessages: 2 });
    expect(screen.getByText('Prefix kept')).toBeTruthy();
    expect(screen.getByText('6')).toBeTruthy();
    expect(screen.getByText('2')).toBeTruthy();
    cleanup();
  });

  it('warns that the cache may be lost when rewrites are allowed', () => {
    draw('optimizer:cache', { mode: 'rewrite' });
    expect(screen.getByText('Rewrites allowed')).toBeTruthy();
    expect(screen.getByRole('note').textContent).toMatch(/cached prefix may be lost/i);
    cleanup();
  });

  it.each([
    ['prompt-cache', /rewrites the start of the conversation/i],
    ['no-new-messages', /everything had already been sent/i],
  ])('explains a step skipped for %s', (reason, text) => {
    draw('optimizer:step', { id: 'ccr', outcome: 'skipped', reason });
    // One sentence, no code next to it (ROUT-1071).
    expect(screen.queryByText(reason)).toBeNull();
    expect(screen.getAllByText(text)).toHaveLength(1);
    cleanup();
  });

  it('states the cache risk once, in the cache box, not again on every applied step', () => {
    draw('optimizer:step', { id: 'ccr', outcome: 'applied', cacheMayBeLost: true });
    expect(screen.queryByRole('note')).toBeNull();
    cleanup();
  });
});

describe('TraceEntryRenderer — router:promotion-guard (ROUT-1067)', () => {
  const entry = (details: Record<string, unknown>) => ({ message: 'router:promotion-guard', panel: 'router-request', details });

  it('shows the requested model, the ceiling, who was left out and who could not be compared, with nothing folded', () => {
    cleanup();
    const { container } = render(<TraceEntryRenderer entry={entry({ requested: 'claude-sonnet', matched: ['anthropic/claude-sonnet'], ceiling: 3, excluded: [{ model: 'anthropic/claude-opus', price: 15 }], priceUnknown: ['local/llama'] })} />);
    expect(screen.getByText('No promotion')).toBeTruthy();
    expect(screen.getByText('claude-sonnet')).toBeTruthy();
    expect(screen.getByText('anthropic/claude-sonnet')).toBeTruthy();
    expect(screen.getByText('$3.00 per 1M tokens')).toBeTruthy();
    expect(screen.getByTestId('promotion-guard-excluded').textContent).toBe('anthropic/claude-opus$15.00 per 1M tokens');
    expect(screen.getByTestId('promotion-guard-unknown').textContent).toContain('local/llama');
    expect(container.querySelector('details')).toBeNull();
    expect(screen.queryByText('router:promotion-guard')).toBeNull();
  });

  it('says that an unpriced requested model sets no ceiling', () => {
    cleanup();
    render(<TraceEntryRenderer entry={entry({ requested: 'local/llama', matched: ['local/llama'], ceiling: null, excluded: [], priceUnknown: ['local/llama'] })} />);
    expect(screen.getByText('Price unknown')).toBeTruthy();
    expect(screen.getByText('The requested model has no price: no model was left out.')).toBeTruthy();
    expect(screen.queryByTestId('promotion-guard-excluded')).toBeNull();
    expect(screen.queryByText('Model of this router')).toBeNull();
  });

  it('is translated', async () => {
    cleanup();
    await i18n.changeLanguage('it');
    render(<TraceEntryRenderer entry={entry({ requested: 'a', matched: ['a'], ceiling: 1, excluded: [{ model: 'b', price: 2 }], priceUnknown: [] })} />);
    expect(screen.getByText('Nessuna promozione')).toBeTruthy();
    expect(screen.getByText('Esclusi perché costano di più')).toBeTruthy();
    await i18n.changeLanguage('en');
  });
});

describe('TraceEntryRenderer — resilience (ROUT-1086)', () => {
  it('resilience:blocked draws the blocked box with the model, the scope and the end of the cooldown', () => {
    const until = Date.parse('2026-12-04T10:01:00Z');
    render(
      <TraceEntryRenderer entry={{
        message: 'resilience:blocked',
        panel: 'router-response',
        details: { modelId: 'anthropic/haiku', callType: 'routing', level: 'connection', until },
      }} />
    );
    expect(screen.getByText(i18n.t('resilience.trace.blockedTitle'))).toBeTruthy();
    expect(screen.getByText('anthropic/haiku')).toBeTruthy();
    expect(screen.getByText(i18n.t('resilience.trace.levels.connection'))).toBeTruthy();
    expect(screen.getByText(new Date(until).toLocaleTimeString())).toBeTruthy();
  });

  it('resilience:excluded lists each excluded model with its scope', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'resilience:excluded',
        panel: 'router-request',
        details: { excluded: [{ modelId: 'anthropic/opus', level: 'connection', until: Date.parse('2026-12-04T10:01:00Z') }, { modelId: 'openai/mini', level: 'model' }] },
      }} />
    );
    expect(screen.getByText(i18n.t('resilience.trace.excludedTitle'))).toBeTruthy();
    expect(screen.getByText('anthropic/opus')).toBeTruthy();
    expect(screen.getByText('openai/mini')).toBeTruthy();
    expect(screen.getByText(i18n.t('resilience.trace.levels.model'))).toBeTruthy();
  });
});

describe('TraceEntryRenderer — provider limit of the pause (ROUT-1200)', () => {
  const until = Date.parse('2026-12-04T10:01:00Z');

  it('resilience:blocked shows the reason, the window and the term source as pills', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'resilience:blocked',
        panel: 'router-response',
        details: { modelId: 'anthropic/haiku', callType: 'routing', level: 'connection', until, limit: { reason: 'provider-limit', window: 'unified-5h', origin: 'provider' } },
      }} />
    );
    expect(screen.getByText(i18n.t('resilience.trace.reasons.provider-limit'))).toBeTruthy();
    expect(screen.getByText(i18n.t('common.quotaWindows.unified-5h'))).toBeTruthy();
    expect(screen.getByText(i18n.t('resilience.trace.origins.provider'))).toBeTruthy();
  });

  it('resilience:blocked without a limit draws no limit pills (absent stays absent, L12)', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'resilience:blocked',
        panel: 'router-response',
        details: { modelId: 'anthropic/haiku', callType: 'routing', level: 'connection', until },
      }} />
    );
    expect(screen.queryByText(i18n.t('resilience.trace.reasons.provider-limit'))).toBeNull();
    expect(screen.queryByText(i18n.t('resilience.trace.origins.provider'))).toBeNull();
  });

  it('an excluded model during a provider-limit pause carries the limit, family window included', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'resilience:excluded',
        panel: 'router-request',
        details: { excluded: [{ modelId: 'anthropic/opus', level: 'connection', until, limit: { reason: 'provider-limit', window: 'unified-7d_opus', origin: 'retry-after' } }] },
      }} />
    );
    expect(screen.getByText(i18n.t('resilience.trace.reasons.provider-limit'))).toBeTruthy();
    expect(screen.getByText(`${i18n.t('common.quotaWindows.unified-7d')} · opus`)).toBeTruthy();
    expect(screen.getByText(i18n.t('resilience.trace.origins.retry-after'))).toBeTruthy();
  });

  it('shows an unknown window as its raw key and hides an unknown origin or reason', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'resilience:blocked',
        panel: 'router-response',
        details: { modelId: 'anthropic/haiku', callType: 'routing', level: 'connection', until, limit: { reason: 'provider-limit', window: 'unified-9x', origin: 'telepathy' } },
      }} />
    );
    expect(screen.getByText('unified-9x')).toBeTruthy();
    expect(screen.queryByText('telepathy')).toBeNull();
  });
});

describe('policy:result:cheapest on quota models (ROUT-1061)', () => {
  const row = (model: string, detail?: Record<string, unknown>) => ({ model, point: 0.5, contribution: 0.5, ...(detail ? { detail } : {}) });

  it('shows the price compared and its origin in words, never the raw keys', () => {
    render(<TraceEntryRenderer entry={{ message: 'policy:result:cheapest', details: { type: 'cheapest', weight: 1, routing: [
      row('a', { costFrom: 'quotaCost', pricePerMillion: 100 }),
      row('b', { costFrom: 'model', pricePerMillion: 9, priceProvider: 'anthropic' }),
      row('c', { costFrom: 'model', pricePerMillion: 2 }),
      row('d'),
    ] } }} />);
    const rows = screen.getAllByTestId('policy-result-row').map(r => r.textContent ?? '');
    expect(rows[0]).toContain('Price compared');
    expect(rows[0]).toContain('$100');
    expect(rows[0]).toContain('equivalent cost of the connection');
    expect(rows[1]).toContain('public price at anthropic');
    expect(rows[2]).toContain('model price');
    expect(rows[3]).not.toContain('Price compared');
    expect(rows.join()).not.toMatch(/costFrom|pricePerMillion|priceProvider/);
  });
});


describe('TraceEntryRenderer — llm-policy verdict (ROUT-1120)', () => {
  it('names the reserve that decided and every model tried, with the cause in words', () => {
    render(<TraceEntryRenderer entry={{ message: 'llm-policy:result', details: { model: 'deepseek/flash', reserve: 1, attempts: [{ model: 'anthropic/haiku', status: 'failed', code: 'upstream_error', reason: '429 rate limit' }, { model: 'deepseek/flash', status: 'ok' }] } }} />);
    expect(screen.getByText('deepseek/flash')).toBeTruthy();
    expect(screen.getByText('reserve 1')).toBeTruthy();
    const attempts = screen.getByTestId('trace-llm-policy-attempts').textContent!;
    expect(attempts).toContain('anthropic/haiku (failed: the provider answered with an error)');
    expect(attempts).toContain('deepseek/flash (answered)');
    expect(attempts).not.toContain('429');
  });

  it('the main model deciding reads main', () => {
    render(<TraceEntryRenderer entry={{ message: 'llm-policy:result', details: { model: 'a', reserve: 0, attempts: [{ model: 'a', status: 'ok' }] } }} />);
    expect(screen.getByText('main')).toBeTruthy();
  });

  it('all models failed reads in words, with each attempt', () => {
    render(<TraceEntryRenderer entry={{ message: 'llm-policy:unavailable', details: { attempts: [{ model: 'a', status: 'timeout', code: 'timeout' }, { model: 'b', status: 'failed', code: 'unusable_answer' }] } }} />);
    expect(screen.getByTestId('trace-llm-policy-failed').textContent).toContain('No routing model gave a usable answer');
    expect(screen.getByTestId('trace-llm-policy-attempts').textContent).toBe('a (too slow) → b (failed: the answer could not be used)');
  });

  it('an older verdict with no attempts still renders', () => {
    render(<TraceEntryRenderer entry={{ message: 'llm-policy:result', details: { model: 'a' } }} />);
    expect(screen.getByText('a')).toBeTruthy();
    expect(screen.queryByTestId('trace-llm-policy-attempts')).toBeNull();
  });
});

describe('TraceEntryRenderer — accessory requests rule (ROUT-1222)', () => {
  const show = (message: string, details: Record<string, unknown>) =>
    render(<TraceEntryRenderer entry={{ message, panel: 'router-response', details }} />);

  // ROUT-1111: router:result is the order decided before the call; the first model may fail and a reserve answer.
  it('router:result with a preferred model first lists the reserves and never claims who served', () => {
    const { container } = show('router:result', { note: 'auxiliary_request', auxiliary: 'classifier', mode: 'models', served: 'dedicated', final: [{ model: 'anthropic/claude-haiku-4-5', weight: 1, hasPrompt: false }, { model: 'openai/b', weight: 0.5, hasPrompt: false }] });
    expect(screen.queryByTestId('trace-auxiliary-rule')).toBeNull();
    expect(container.textContent).toContain('Accessory requests without AI routing');
    expect(container.textContent).toContain('Accessory request Classifier');
    expect(container.textContent).toContain('Who serves them Dedicated model');
    expect(container.textContent).toContain('Reserve models openai/b');
    expect(container.textContent).not.toMatch(/serves the request|Served by/);
    expect(container.textContent).not.toContain('auxiliary_request');
    cleanup();
  });

  it('router:result ordered by the router itself says so', () => {
    show('router:result', { note: 'auxiliary_request', auxiliary: 'title', mode: 'client-model', served: 'router', final: [{ model: 'openai/c', weight: 1, hasPrompt: false }] });
    expect(screen.getByTestId('trace-auxiliary-rule').textContent).toBe("No preferred model could serve: the router's policies that do not call a model chose openai/c, without AI routing.");
    cleanup();
  });

  it('router:auxiliary with no valid model names the reason and each model left out', () => {
    const { container } = show('router:auxiliary', { kind: 'classifier', mode: 'models', preferred: ['openai/a', 'openai/old'], reason: 'not_valid', notValid: [{ model: 'openai/a', reason: 'limit' }, { model: 'openai/old', reason: 'brand_new' }] });
    expect(screen.getByTestId('trace-auxiliary-rule').textContent).toBe("No preferred model can serve now: the router's policies that do not call a model order its models.");
    expect(container.textContent).toContain('Preferred models openai/a, openai/old');
    expect(container.textContent).toContain('openai/a (over a limit)');
    expect(container.textContent).toContain('openai/old (brand_new)');
    cleanup();
  });

  it('router:auxiliary with a first model says it is tried first', () => {
    show('router:auxiliary', { kind: 'summary', mode: 'client-model', preferred: ['openai/a'], first: 'openai/a' });
    expect(screen.getByTestId('trace-auxiliary-rule').textContent).toBe('openai/a is tried first; no model decides the order.');
    cleanup();
  });
});

describe('TraceEntryRenderer — recomposed answer of a snapshot (ROUT-892)', () => {
  const body = { object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'line one\nline two' }, finish_reason: 'stop' }] };

  it('a streamed snapshot stored without its chunks shows the text, one object and says the chunks were not kept', () => {
    render(<TraceEntryRenderer entry={{ message: 'content:returned', panel: 'response', details: { streamed: true }, content: { body } }} />);
    const object = screen.getByRole('region', { name: 'Recomposed response' });
    expect(object.textContent).toContain('"finish_reason": "stop"');
    expect(screen.getByText('Recomposed from the stream. The original chunks were not kept for this call.')).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByRole('group', { name: 'Response view' })).toBeNull();
    cleanup();
  });

  it('an interrupted snapshot says so; a non-streamed one carries no note', () => {
    render(<TraceEntryRenderer entry={{ message: 'content:returned', panel: 'response', details: { streamed: true, interrupted: true }, content: { body } }} />);
    expect(screen.getByRole('status').textContent).toContain('stopped before the end');
    cleanup();
    render(<TraceEntryRenderer entry={{ message: 'content:returned', panel: 'response', details: { status: 200 }, content: { body } }} />);
    expect(screen.queryByText(/were not kept/)).toBeNull();
    cleanup();
  });

  it('a snapshot stored before the recomposed object shows its text as text', () => {
    render(<TraceEntryRenderer entry={{ message: 'content:returned', panel: 'response', details: { streamed: true }, content: { responseText: 'old answer' } }} />);
    expect(screen.getByText('old answer')).toBeTruthy();
    expect(screen.queryByText(/"responseText"/)).toBeNull();
    expect(screen.queryByRole('region', { name: 'Recomposed response' })).toBeNull();
    cleanup();
  });
});

describe('TraceEntryRenderer — answer made of tool calls only (ROUT-892)', () => {
  it('shows no empty text box, only the recomposed object', () => {
    render(<TraceEntryRenderer entry={{ message: 'model:success', panel: 'response', details: { modelId: 'm' }, content: { responseText: '', responseJSON: { type: 'message', content: [{ type: 'tool_use', name: 'weather' }] } } }} />);
    expect(screen.queryByText('response text')).toBeNull();
    expect(screen.getByRole('region', { name: 'Recomposed response' }).textContent).toContain('"tool_use"');
    cleanup();
  });
});

describe('TraceEntryRenderer — stream chunks kept in the trace (ROUT-892 AC2)', () => {
  const body = { object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'Ciao' }, finish_reason: 'stop' }] };
  const chunks = [{ at: 120, data: '{"choices":[{"delta":{"content":"Ci"}}]}' }, { at: 135, data: '{"choices":[{"delta":{"content":"ao"}}]}' }];

  it('a streamed snapshot opens on the object; the chunks are one explicit click away, numbered and timed', () => {
    render(<TraceEntryRenderer entry={{ message: 'content:from-provider', panel: 'response', details: { streamed: true }, content: { body, chunks } }} />);
    expect(screen.getByRole('region', { name: 'Recomposed response' })).toBeTruthy();
    expect(screen.queryByText(/were not kept/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Chunks (2)' }));
    const table = screen.getByLabelText('Stream chunks as received');
    expect(table.textContent).toContain('+135 ms');
    expect(table.textContent).toContain('{"choices":[{"delta":{"content":"ao"}}]}');
    cleanup();
  });

  it('a capped stream says how many chunks there were', () => {
    render(<TraceEntryRenderer entry={{ message: 'content:returned', panel: 'response', details: { streamed: true }, content: { body, chunks, chunksTotal: 1500 } }} />);
    expect(screen.getByText('The trace keeps the first 2 of 1500 chunks.')).toBeTruthy();
    cleanup();
  });

  it('a verbatim forward shows its chunks next to the object, not as detail fields', () => {
    render(<TraceEntryRenderer entry={{ message: 'model:success', panel: 'response', details: { modelId: 'm' }, content: { responseText: 'Ciao', responseJSON: { type: 'message', content: [{ type: 'text', text: 'Ciao' }] }, chunks } }} />);
    expect(screen.getByRole('button', { name: 'Chunks (2)' })).toBeTruthy();
    expect(screen.queryByText(/"at": 120/)).toBeNull();
    cleanup();
  });
});

describe('TraceEntryRenderer — no model while the provider limit lasts (ROUT-1089)', () => {
  const until = Date.parse('2026-12-10T08:00:00Z');

  it('resilience:exhausted names the connection, the model, the reset date, the limit and the Retry-After', () => {
    render(
      <TraceEntryRenderer entry={{
        message: 'resilience:exhausted',
        panel: 'router-response',
        details: {
          code: 'provider_limit_paused',
          paused: [{ modelId: 'anthropic-oauth/claude-opus', connection: 'Claude Max', until, window: 'unified-7d', origin: 'provider' }],
          retryAfter: 3600,
          message: 'Provider usage limit reached on connection "Claude Max"',
        },
      }} />
    );
    expect(screen.getByText(i18n.t('resilience.trace.exhaustedTitle'))).toBeTruthy();
    expect(screen.getByText('Claude Max')).toBeTruthy();
    expect(screen.getByText('anthropic-oauth/claude-opus')).toBeTruthy();
    expect(screen.getByText(new Date(until).toLocaleString())).toBeTruthy();
    expect(screen.getByText(i18n.t('common.quotaWindows.unified-7d'))).toBeTruthy();
    expect(screen.getByText(i18n.t('resilience.trace.retryAfter', { seconds: '3600' }))).toBeTruthy();
    expect(screen.queryByText('resilience:exhausted')).toBeNull();
  });
});

describe('errorCodeLabel (ROUT-1089)', () => {
  it('puts a Routerly error code in words and leaves an unknown code or a provider text as it is', () => {
    expect(errorCodeLabel(i18n.t, 'provider_limit_paused')).toBe(i18n.t('usage.errorCodes.provider_limit_paused'));
    expect(errorCodeLabel(i18n.t, 'provider_limit_paused')).not.toBe('provider_limit_paused');
    expect(errorCodeLabel(i18n.t, 'some_new_code')).toBe('some_new_code');
    expect(errorCodeLabel(i18n.t, '429 Too many requests')).toBe('429 Too many requests');
  });
});

// RLY-739: a guardrail judge over budget is traced with the rule `budget`.
describe('guardrail judge over budget', () => {
  it('names the budget in words, both as an error code and as the rule of the block', () => {
    expect(errorCodeLabel(i18n.t, 'budget')).toBe('Budget exceeded');
    expect(errorCodeLabel(i18n.t, 'budget_exceeded')).toBe('Budget exceeded');
    const { container } = render(<TraceEntryRenderer entry={{ message: 'guardrail:triggered', details: { rule: 'budget', target: 'request', block: true, log: false } }} />);
    expect(container.textContent).toContain('Budget exceeded');
  });
});

describe('policy:result:cheapest with time-of-day prices (ROUT-1323)', () => {
  it('shows the price compared and the active window, never the raw keys; no window row without one', () => {
    render(<TraceEntryRenderer entry={{ message: 'policy:result:cheapest', details: { type: 'cheapest', weight: 1, routing: [
      { model: 'ds', point: 1, contribution: 1, avgCostPerMillion: 1.32, detail: { pricePerMillion: 1.32, priceWindow: 'off-peak' } },
      { model: 'hk', point: 0.88, contribution: 0.88, avgCostPerMillion: 1.5, detail: { pricePerMillion: 1.5 } },
    ] } }} />);
    const rows = screen.getAllByTestId('policy-result-row').map(r => r.textContent ?? '');
    expect(rows[0]).toContain('Price compared');
    expect(rows[0]).toContain('$1.32');
    expect(rows[0]).toContain('Time-of-day price');
    expect(rows[0]).toContain('off-peak');
    expect(rows[1]).toContain('$1.5');
    expect(rows[1]).not.toContain('Time-of-day price');
    expect(rows.join()).not.toMatch(/avgCostPerMillion|pricePerMillion|priceWindow/);
  });
});

describe('TraceEntryRenderer — level and reset of a violated limit', () => {
  const resetsAt = '2026-12-11T00:00:00.000Z';
  const base = { metric: 'cost', window: 'daily', limit: 5, current: 7.5, resetsAt };
  const violated = [
    { ...base, level: 'user', user: 'a@x.io', group: 'team-a' },
    { ...base, level: 'model', model: 'gpt' },
    { ...base, group: 'team-b' },
  ];

  it.each([
    ['router:intake', { excludedByLimits: [{ model: 'openai/gpt-4o', violated }] }],
    ['budget:checked', { model: 'openai/gpt-4o', allowed: false, violated }],
  ])('%s names every level and when it resets', (message, details) => {
    cleanup();
    const { container } = render(<TraceEntryRenderer entry={{ message, panel: 'request', details }} />);
    const text = container.textContent!;
    expect(text).toContain('User: a@x.io');
    expect(text).toContain('Group: team-a');
    expect(text).toContain('Model: gpt');
    expect(text).toContain('Group: team-b');
    expect(text).toContain(`Resets at ${new Date(resetsAt).toLocaleString('en')}`);
    expect(text).toContain('$7.50 / $5.00');
  });
});

describe('TraceEntryRenderer — quota-throttle (ROUT-1374)', () => {
  const entry = (unscored: unknown[]) => ({ message: 'policy:result:quota-throttle', details: { type: 'quota-throttle', routing: [], unscored } });
  const detail = { window: 'unified-7d', kind: 'weekly', quota_source: 'provider', stale: false, used: 71.5, cap: 90, base: 0.7944, ratio: 0.85, rate_ratio: 1.75, grant: 0.4, throttled: true, held: false, hours_left: 30.25, admitted: false };

  it('shows the numbers of a judged model: moved last, source, window, used, cap, level, share, pace and hours', () => {
    render(<TraceEntryRenderer entry={entry([{ model: 'anthropic/sonnet', reason: 'throttled', detail }])} />);
    expect(screen.getByText('Quota throttle')).toBeTruthy();
    expect(screen.getByText('anthropic/sonnet')).toBeTruthy();
    expect(screen.getByText('moved last')).toBeTruthy();
    expect(screen.getByText('Provider')).toBeTruthy();
    expect(screen.getByText('Weekly (7 days)')).toBeTruthy();
    expect(screen.getByText('71.5 %')).toBeTruthy();
    expect(screen.getByText('90 %')).toBeTruthy();
    expect(screen.getByText('85 %')).toBeTruthy();
    expect(screen.getByText('40 %')).toBeTruthy();
    expect(screen.getByText('1.75× sustainable')).toBeTruthy();
    expect(screen.getByText('30.3 h')).toBeTruthy();
    expect(document.body.textContent).not.toContain('NaN');
  });

  it('marks an admitted model that waits to rise, an expired value and a config that is not valid', () => {
    render(<TraceEntryRenderer entry={entry([{ model: 'm', reason: 'within_pace', detail: { ...detail, admitted: true, held: true, stale: true, config_invalid: true } }])} />);
    expect(screen.getByText('kept')).toBeTruthy();
    expect(screen.getByText('waiting to rise')).toBeTruthy();
    expect(screen.getByText('expired value')).toBeTruthy();
    expect(screen.getByText('saved settings not valid: defaults used')).toBeTruthy();
  });

  it('says in words why a model was not judged, with no numbers', () => {
    render(<TraceEntryRenderer entry={entry([{ model: 'a', reason: 'too_early', detail: { window: 'x', kind: 'session', quota_source: 'declared', stale: false } }, { model: 'b', reason: 'no_data' }, { model: 'c', reason: 'no_reset' }])} />);
    expect(screen.getByText('window just opened')).toBeTruthy();
    expect(screen.getByText('no quota data')).toBeTruthy();
    expect(screen.getByText('reset time unknown')).toBeTruthy();
    expect(screen.queryByText('Requests allowed')).toBeNull();
  });

  it('a trace without `unscored` or `detail` does not break', () => {
    const { container } = render(<TraceEntryRenderer entry={{ message: 'policy:result:quota-throttle', details: { routing: [] } }} />);
    expect(container.textContent).toContain('Quota throttle');
    cleanup();
    render(<TraceEntryRenderer entry={entry([{ model: 'm', reason: 'weird' }])} />);
    expect(screen.getByText('weird')).toBeTruthy();
  });
});

describe('TraceEntryRenderer — reasoning figures of model:success (ROUT-1331)', () => {
  it('labels them in words, never with the raw keys', () => {
    const { container } = render(<TraceEntryRenderer entry={{ message: 'model:success', details: { modelId: 'm', answerTtftMs: 90, reasoningTokens: 7, reasoningTokensSource: 'estimate' } }} />);
    for (const raw of ['answerTtftMs', 'reasoningTokens', 'reasoningTokensSource']) expect(container.textContent).not.toContain(raw);
    expect(container.textContent).toContain('First answer token');
    expect(container.textContent).toContain('Estimate');
  });
});
