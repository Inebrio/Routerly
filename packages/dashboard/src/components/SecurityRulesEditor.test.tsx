import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import type { PiiPolicy } from '@routerly/shared';
import { SecurityRulesEditor, type RuleWithId } from './SecurityRulesEditor';
import { getModels } from '../api';
import { MemoryRouter } from 'react-router-dom';
import { ruleSideText } from './SecurityRulesEditor';

let canReadModels = true;
vi.mock('../AuthContext', () => ({ useAuth: () => ({ can: (p: string) => p !== 'model:read' || canReadModels }) }));

// No real network: the judge-model picker calls getModels on mount.
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), getModels: vi.fn().mockResolvedValue([]) }));

function setup(policy: PiiPolicy) {
  let current: PiiPolicy[] = [policy];
  const setPii = vi.fn((u: PiiPolicy[] | ((p: PiiPolicy[]) => PiiPolicy[])) => { current = typeof u === 'function' ? u(current) : u; });
  render(<SecurityRulesEditor rules={[]} setRules={vi.fn()} piiPolicies={[policy]} setPiiPolicies={setPii} />);
  return { get: () => current[0]! };
}

describe('SecurityRulesEditor PII mode (ROUT-565)', () => {
  it('defaults to redact and switches to reversible, moving a response-only target to request', () => {
    const s = setup({ enabled: true, target: 'response', entities: ['EMAIL'] });
    const mode = screen.getByRole('combobox', { name: 'Mode' });
    expect(mode.textContent).toContain('Redact');
    fireEvent.click(mode);
    fireEvent.click(screen.getByRole('option', { name: /Reversible/ }));
    expect(s.get().mode).toBe('reversible');
    expect(s.get().target).toBe('request');
  });

  it('reversible: explains the limits, hides the streaming buffer and the target choice (always request in, answer restored)', () => {
    setup({ enabled: true, target: 'both', mode: 'reversible', entities: ['EMAIL'] });
    expect(screen.getByText(/in memory for one request only/)).toBeInTheDocument();
    expect(screen.queryByText('Streaming buffer size (characters)')).toBeNull();
    expect(screen.queryByLabelText('response')).toBeNull();
    expect(screen.queryByLabelText('request')).toBeNull();
  });
});

describe('SecurityRulesEditor controls (ROUT-873)', () => {
  it('has no native select or checkbox outside Toggle and Checkbox: target is a labelled checkbox group', () => {
    const s = setup({ enabled: true, target: 'request', entities: ['EMAIL'] });
    expect(document.querySelector('select')).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Response' }));
    expect(s.get().target).toBe('both');
    // At least one side stays on: the only checked side cannot be switched off.
    fireEvent.click(screen.getByRole('checkbox', { name: 'Request' }));
    expect(s.get().target).toBe('both');
  });

  it('the policy on/off switch is a Toggle', () => {
    const s = setup({ enabled: true, target: 'request', entities: [] });
    fireEvent.click(screen.getByRole('switch'));
    expect(s.get().enabled).toBe(false);
  });
});

describe('SecurityRulesEditor model selectors (ROUT-899)', () => {
  const m = (id: string, extra: object = {}) => ({ id, provider: 'openai', ...extra });
  const models = [m('ok'), m('off', { enabled: false }), m('noconn', { connectionEnabled: false }), m('emb', { capabilities: { embedding: true } }), m('emb-off', { enabled: false, capabilities: { embedding: true } })];
  const topic = (config: object) => ({ _id: 'r1', type: 'topic', target: 'both', block: true, config: { allowedTopics: 'x', ...config } }) as unknown as RuleWithId;
  const semantic = (config: object) => ({ _id: 'r2', type: 'semantic', target: 'request', block: true, config: { examples: [], ...config } }) as unknown as RuleWithId;
  const show = (rule: RuleWithId) => render(<MemoryRouter><SecurityRulesEditor rules={[rule]} setRules={vi.fn()} piiPolicies={[]} setPiiPolicies={vi.fn()} /></MemoryRouter>);
  const options = (name: string) => {
    fireEvent.click(screen.getByRole('combobox', { name }));
    const out = screen.queryAllByRole('option').map(o => o.textContent);
    fireEvent.keyDown(screen.getByRole('combobox', { name }), { key: 'Escape' });
    return out;
  };
  beforeEach(() => { canReadModels = true; vi.mocked(getModels).mockClear(); vi.mocked(getModels).mockResolvedValue(models as never); });

  const label = (row: string | null) => row?.split(/(?=Disabled|Connection disabled)/)[0];
  it('judge: chat models only, the blocked ones listed with the reason (ROUT-1035); a disabled saved judge and reserve stay with the notice', async () => {
    show(topic({ modelId: 'off', fallbackModelIds: ['noconn'] }));
    await waitFor(() => expect(screen.getAllByTestId('blocked-model-notice')).toHaveLength(2));
    expect(screen.getByRole('combobox', { name: 'Judge model' })).toHaveTextContent('off');
    expect(options('Judge model').map(label)).toEqual(['okopenai', 'offopenai', 'noconnopenai']);
  });

  it('semantic: embedding models only, the disabled one listed with the reason and the saved one flagged', async () => {
    show(semantic({ embeddingModelId: 'emb-off' }));
    await screen.findByTestId('blocked-model-notice');
    expect(options('Embedding model').map(label)).toEqual(['embopenai', 'emb-offopenai']);
  });

  it('read error: says so, keeps the saved value, judges nothing', async () => {
    vi.mocked(getModels).mockRejectedValue(new Error('boom'));
    show(topic({ modelId: 'off' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Judge model' })).toHaveTextContent('off');
    expect(screen.queryByTestId('blocked-model-notice')).toBeNull();
  });

  it('without model:read no request is made and the saved id stays', () => {
    canReadModels = false;
    show(topic({ modelId: 'off' }));
    expect(getModels).not.toHaveBeenCalled();
    expect(screen.getByRole('combobox', { name: 'Judge model' })).toHaveTextContent('off');
    expect(screen.queryByTestId('blocked-model-notice')).toBeNull();
  });
});

describe('ruleSideText (ROUT-918): the sides a rule acts on, as the editor reads them', () => {
  const t = (k: string, d: string) => ({ 'common.securityRules.side.request': 'Request', 'common.securityRules.side.response': 'Response', 'common.securityRules.side.inject': 'Inject' } as Record<string, string>)[k] ?? d;
  it('request, response, both and inject-only rules', () => {
    expect(ruleSideText(t, { type: 'regex', target: 'request', block: true, log: true, config: { patterns: [] } } as never)).toBe('Request');
    expect(ruleSideText(t, { type: 'regex', target: 'response', block: true, log: true, config: { patterns: [] } } as never)).toBe('Response');
    expect(ruleSideText(t, { type: 'topic', target: 'both', block: true, log: true, config: {} } as never)).toBe('Request, Response');
    expect(ruleSideText(t, { type: 'topic', inject: true, log: true, config: {} } as never)).toBe('Inject');
  });
});

describe('SecurityRulesEditor request rounds (ROUT-1416)', () => {
  const rule = (target: string, extra: object = {}) => ({ _id: 'r1', type: 'regex', target, block: true, log: true, config: { patterns: ['x'] }, ...extra }) as unknown as RuleWithId;
  const show = (r: RuleWithId) => {
    const setRules = vi.fn();
    render(<MemoryRouter><SecurityRulesEditor rules={[r]} setRules={setRules} piiPolicies={[]} setPiiPolicies={vi.fn()} /></MemoryRouter>);
    return setRules;
  };
  const apply = (setRules: ReturnType<typeof vi.fn>) => (setRules.mock.calls[setRules.mock.calls.length - 1]![0] as (p: RuleWithId[]) => RuleWithId[])([rule('request')])[0]!;

  it('request rule: the selector is in Advanced settings; picking first saves it, every removes it', () => {
    const setRules = show(rule('request'));
    fireEvent.click(within(screen.getByTestId('rule-advanced')).getByRole('button', { name: /Advanced/ }));
    fireEvent.click(screen.getByRole('combobox', { name: 'Tool-call rounds' }));
    fireEvent.click(screen.getByRole('option', { name: 'Check the first round only' }));
    expect(apply(setRules).requestRounds).toBe('first');
  });

  it('opens on a saved first, and picking every drops the field', () => {
    const setRules = show(rule('both', { requestRounds: 'first' }));
    expect(screen.getByRole('combobox', { name: 'Tool-call rounds' })).toHaveTextContent('Check the first round only');
    fireEvent.click(screen.getByRole('combobox', { name: 'Tool-call rounds' }));
    fireEvent.click(screen.getByRole('option', { name: 'Check every round' }));
    expect(apply(setRules)).not.toHaveProperty('requestRounds');
  });

  it('a response-only rule has no selector', () => {
    show(rule('response'));
    expect(screen.queryByTestId('rule-advanced')).toBeNull();
  });

  it('text checked: picking a scope saves it, the default removes the field (RLY-644)', () => {
    const setRules = show(rule('request'));
    fireEvent.click(within(screen.getByTestId('rule-advanced')).getByRole('button', { name: /Advanced/ }));
    expect(screen.getByRole('combobox', { name: 'Text checked' })).toHaveTextContent('All new text');
    fireEvent.click(screen.getByRole('combobox', { name: 'Text checked' }));
    fireEvent.click(screen.getByRole('option', { name: 'The whole conversation' }));
    expect(apply(setRules).requestScope).toBe('conversation');
  });

  it('opens on a saved scope; going back to all new text drops the field', () => {
    const setRules = show(rule('both', { requestScope: 'user' }));
    fireEvent.click(screen.getByRole('combobox', { name: 'Text checked' }));
    fireEvent.click(screen.getByRole('option', { name: 'All new text' }));
    expect(apply(setRules)).not.toHaveProperty('requestScope');
  });
});
