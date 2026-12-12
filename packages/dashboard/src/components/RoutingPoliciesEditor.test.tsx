import React, { useState } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { RoutingPoliciesEditor, mkPolicyId, type PolicyItem } from './RoutingPoliciesEditor';
import { contextPolicyError, decisionPolicyProblems, inertiaProblems, policiesConfigError, policyErrorText } from './routingPolicyValidation';
import { ReadOnlyFieldset } from './ProfileDraftControls';
import { ORCHESTRATOR_POLICY_TYPES } from '@routerly/shared';
import i18n from '../i18n';

vi.mock('../AuthContext', () => ({ useAuth: () => ({ can: () => true }) }));
vi.mock('../api', () => ({
  getProviderDescriptors: vi.fn(async () => [
    { id: 'typesafe', label: 'TypeSafe', nativeCapabilities: { decision: true } },
    { id: 'ollama', label: 'Ollama', nativeCapabilities: {} },
  ]),
}));

let latest: PolicyItem[] = [];

function Harness({ initial, context }: { initial: PolicyItem[]; context?: 'router' | 'orchestrator' }) {
  const [policies, setPolicies] = useState(initial);
  latest = policies;
  return <RoutingPoliciesEditor policies={policies} setPolicies={setPolicies} models={[]} modelsState="loaded" {...(context && { kind: context })} />;
}

/** Parameters live in the closed Advanced settings (L13): open them all. */
const openAdvanced = () => screen.queryAllByRole('button', { name: 'Advanced settings', expanded: false }).forEach(b => fireEvent.click(b));

const ctx = (config?: Record<string, unknown>): PolicyItem => ({ internalId: mkPolicyId(), type: 'context', enabled: true, ...(config && { config }) });

describe('context policy compaction fields', () => {
  it('hides ratio and score until allowCompaction is on, then stores values', () => {
    render(<Harness initial={[ctx()]} />);
    expect(screen.queryAllByRole('spinbutton')).toHaveLength(0);
    fireEvent.click(screen.getByRole('switch'));
    expect(latest[0]!.config).toEqual({ allowCompaction: true });
    openAdvanced();
    const [ratio, score] = screen.getAllByRole('spinbutton') as HTMLInputElement[];
    expect(ratio!.placeholder).toBe('2');
    expect(score!.placeholder).toBe('0.8');
    fireEvent.change(ratio!, { target: { value: '3' } });
    fireEvent.change(score!, { target: { value: '0.6' } });
    expect(latest[0]!.config).toEqual({ allowCompaction: true, feasibilityRatio: 3, compactScore: 0.6 });
  });

  it('omits emptied fields and drops everything when toggled off', () => {
    render(<Harness initial={[ctx({ allowCompaction: true, feasibilityRatio: 3 })]} />);
    fireEvent.change(screen.getAllByRole('spinbutton')[0]!, { target: { value: '' } });
    expect(latest[0]!.config).toEqual({ allowCompaction: true });
    expect('feasibilityRatio' in latest[0]!.config!).toBe(false);
    fireEvent.click(screen.getByRole('switch'));
    expect(latest[0]!.config).toBeUndefined();
  });

  it('shows an inline error for an invalid ratio and score', () => {
    render(<Harness initial={[ctx({ allowCompaction: true })]} />);
    openAdvanced();
    const [ratio, score] = screen.getAllByRole('spinbutton');
    fireEvent.change(ratio!, { target: { value: '1' } });
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(policiesConfigError(latest)).toBe('common.routingPolicies.context.ratioInvalid');
    fireEvent.change(ratio!, { target: { value: '2' } });
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.change(score!, { target: { value: '1.5' } });
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(policiesConfigError(latest)).toBe('common.routingPolicies.context.scoreInvalid');
  });

  it('is hidden in orchestrator context', () => {
    render(<Harness initial={[ctx({ allowCompaction: true })]} context="orchestrator" />);
    expect(screen.queryAllByRole('spinbutton')).toHaveLength(0);
  });
});

describe('contextPolicyError', () => {
  it('mirrors server bounds', () => {
    expect(contextPolicyError(undefined)).toBeUndefined();
    expect(contextPolicyError({ feasibilityRatio: 1.01, compactScore: 0 })).toBeUndefined();
    expect(contextPolicyError({ compactScore: 1 })).toBeUndefined();
    expect(contextPolicyError({ feasibilityRatio: 1 })).toBeDefined();
    expect(contextPolicyError({ feasibilityRatio: NaN })).toBeDefined();
    expect(contextPolicyError({ compactScore: -0.1 })).toBeDefined();
  });
});

describe('budget-remaining near-limit penalty (ROUT-683)', () => {
  it('stores nearLimit and penalty as policy config (scores only)', () => {
    render(<Harness initial={[{ internalId: mkPolicyId(), type: 'budget-remaining', enabled: true }]} />);
    openAdvanced();
    const [near, penalty] = screen.getAllByRole('spinbutton') as HTMLInputElement[];
    fireEvent.change(near!, { target: { value: '0.8' } });
    fireEvent.change(penalty!, { target: { value: '0.5' } });
    expect(latest[0]!.config).toMatchObject({ nearLimit: 0.8, penalty: 0.5 });
  });
});

describe('quota-reserve reserve percentage (ROUT-573)', () => {
  it('stores an integer 0-100, clamps, and omits the value when emptied (default 20 shown as placeholder)', () => {
    render(<Harness initial={[{ internalId: mkPolicyId(), type: 'quota-reserve', enabled: true }]} />);
    // L13: the threshold is a parameter, kept in the closed Advanced settings.
    expect(screen.queryByRole('spinbutton')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /advanced settings/i }));
    const input = screen.getByRole('spinbutton') as HTMLInputElement;
    expect(input.placeholder).toBe('20');
    fireEvent.change(input, { target: { value: '35.4' } });
    expect(latest[0]!.config).toEqual({ reservePercent: 35 });
    fireEvent.change(input, { target: { value: '250' } });
    expect(latest[0]!.config).toEqual({ reservePercent: 100 });
    fireEvent.change(input, { target: { value: '' } });
    expect(latest[0]!.config!.reservePercent).toBeUndefined();
  });

  it('opens the Advanced settings by itself when a custom reserve is saved', () => {
    render(<Harness initial={[{ internalId: mkPolicyId(), type: 'quota-reserve', enabled: true, config: { reservePercent: 30 } }]} />);
    expect((screen.getByRole('spinbutton') as HTMLInputElement).value).toBe('30');
  });
});
describe('window-pacing config (ROUT-572)', () => {
  const wp = (config?: Record<string, unknown>): PolicyItem => ({ internalId: mkPolicyId(), type: 'window-pacing', enabled: true, ...(config && { config }) });

  it('shows no parameter until Advanced settings is opened (closed by default)', () => {
    render(<Harness initial={[wp()]} />);
    expect(screen.getByTestId('window-pacing-advanced-0')).toBeInTheDocument();
    expect(screen.queryAllByRole('spinbutton')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: /advanced/i }));
    expect(screen.getAllByRole('spinbutton')).toHaveLength(4);
  });

  it('labels every parameter with FormField, one per row, like the other policies (L13, ROUT-879)', () => {
    render(<Harness initial={[wp()]} />);
    fireEvent.click(screen.getByRole('button', { name: /advanced/i }));
    const stack = screen.getByTestId('window-pacing-params-0');
    expect(stack.className).toBe('stack');
    for (const name of ['Steepness', /Reset near below/, 'Boost when reset is near', /Ignore the start/]) {
      expect(stack.contains(screen.getByRole('spinbutton', { name }))).toBe(true);
    }
    expect(screen.getByRole('button', { name: 'Windows considered' })).toBeInTheDocument();
  });

  it('stores the numeric parameters; placeholders are the defaults; an emptied field drops the key', () => {
    render(<Harness initial={[wp()]} />);
    fireEvent.click(screen.getByRole('button', { name: /advanced/i }));
    const [gain, near, boost, min] = screen.getAllByRole('spinbutton') as HTMLInputElement[];
    expect([gain!.placeholder, near!.placeholder, boost!.placeholder, min!.placeholder]).toEqual(['1', '0.2', '1.5', '0.05']);
    fireEvent.change(gain!, { target: { value: '0.5' } });
    fireEvent.change(boost!, { target: { value: '2' } });
    fireEvent.change(min!, { target: { value: '0.1' } });
    expect(latest[0]!.config).toEqual({ gain: 0.5, nearResetBoost: 2, minElapsed: 0.1 });
    fireEvent.change(gain!, { target: { value: '' } });
    expect(JSON.parse(JSON.stringify(latest[0]!.config))).toEqual({ nearResetBoost: 2, minElapsed: 0.1 });
  });

  it('opens by itself with a custom value, and shows the inline error of an invalid one; Save is blocked', () => {
    render(<Harness initial={[wp({ gain: 20, gian: 1 })]} />);
    expect(screen.getAllByRole('spinbutton')).toHaveLength(4);
    const alerts = screen.getAllByRole('alert').map(a => a.textContent);
    expect(alerts.length).toBe(2);
    expect(policiesConfigError(latest)).toBe('common.routingPolicies.windowPacing.errors.invalid');
    fireEvent.change(screen.getAllByRole('spinbutton')[0]!, { target: { value: '2' } });
    expect(screen.getAllByRole('alert')).toHaveLength(1);                         // the typo key stays
  });

  it('a valid config does not block Save; a disabled policy is not checked', () => {
    expect(policiesConfigError([{ type: 'window-pacing', enabled: true, config: { gain: 2, kinds: ['session'] } }])).toBeUndefined();
    expect(policiesConfigError([{ type: 'window-pacing', enabled: false, config: { gain: -1 } }])).toBeUndefined();
  });
});

describe('quota-throttle config (ROUT-1374)', () => {
  const qt = (config?: Record<string, unknown>): PolicyItem => ({ internalId: mkPolicyId(), type: 'quota-throttle', enabled: true, ...(config && { config }) });
  const caps = ['Session windows, day (%)', 'Session windows, night (%)', 'Session windows, weekend (%)', 'Weekly and longer windows (%)'];

  it('shows the four caps in view and everything else in the closed Advanced settings (L13)', () => {
    render(<Harness initial={[qt()]} />);
    for (const name of caps) expect(screen.getByRole('spinbutton', { name })).toBeInTheDocument();
    expect(screen.getAllByRole('spinbutton')).toHaveLength(4);
    expect(screen.getByTestId('quota-throttle-advanced-0')).toBeInTheDocument();
    expect(screen.queryByTestId('quota-throttle-params-0')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /advanced/i }));
    expect(screen.getByTestId('quota-throttle-params-0')).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Follow the pace of use' })).toBeChecked();
  });

  it('adding the policy writes no config (off until the operator sets something, L12); a typed cap is stored and an emptied one dropped', () => {
    render(<Harness initial={[qt()]} />);
    expect(latest[0]!.config).toBeUndefined();
    const day = screen.getByRole('spinbutton', { name: caps[0]! }) as HTMLInputElement;
    expect(day.placeholder).toBe('100');
    fireEvent.change(day, { target: { value: '80' } });
    fireEvent.change(screen.getByRole('spinbutton', { name: caps[3]! }), { target: { value: '90' } });
    expect(latest[0]!.config).toEqual({ dayCap: 80, weeklyCap: 90 });
    fireEvent.change(day, { target: { value: '' } });
    fireEvent.change(screen.getByRole('spinbutton', { name: caps[3]! }), { target: { value: '' } });
    expect(latest[0]!.config).toBeUndefined();
  });

  it('says in words where the slowdown starts and stops, and follows the pace switch', () => {
    render(<Harness initial={[qt({ hard: 0.9 })]} />);
    const text = () => screen.getByTestId('quota-throttle-summary-0').textContent;
    expect(text()).toContain('Slows down from 80% of the cap, or when the pace goes beyond the sustainable one');
    expect(text()).toContain('stops at 90%');
    fireEvent.click(screen.getByRole('switch', { name: 'Follow the pace of use' }));
    expect(latest[0]!.config).toEqual({ hard: 0.9, rateControl: false });
    expect(text()).toContain('Slows down from 80% of the cap and stops at 90%.');
    fireEvent.click(screen.getByRole('switch', { name: 'Follow the pace of use' }));
    expect(latest[0]!.config).toEqual({ hard: 0.9 });
  });

  it('opens by itself with a saved advanced value and shows the inline error of an invalid one; Save is blocked', () => {
    render(<Harness initial={[qt({ soft: 0.96 })]} />);
    expect(screen.getByTestId('quota-throttle-params-0')).toBeInTheDocument();
    expect(screen.getAllByRole('alert').map(a => a.textContent).join(' ')).toContain('must be lower than its end');
    expect(policiesConfigError(latest)).toBe('common.routingPolicies.quotaThrottle.errors.invalid');
    fireEvent.change(screen.getByRole('spinbutton', { name: /Slowdown starts/ }), { target: { value: '0.5' } });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(policiesConfigError(latest)).toBeUndefined();
  });

  it('an invalid cap shows its error in view; a key the form has no field for is still named', () => {
    render(<Harness initial={[qt({ dayCap: 101, cap: 80 })]} />);
    const alerts = screen.getAllByRole('alert').map(a => a.textContent);
    expect(alerts.some(a => a!.includes('must be between 0 and 100'))).toBe(true);
    expect(alerts.some(a => a!.includes('Unknown setting “cap”'))).toBe(true);
  });

  it('keeps a saved time zone the browser list lacks, and stores the kinds', () => {
    render(<Harness initial={[qt({ timezone: 'Mars/Olympus' })]} />);
    expect(screen.getByRole('combobox', { name: 'Time zone' })).toHaveTextContent('Mars/Olympus');
    fireEvent.click(screen.getByRole('button', { name: 'Windows considered' }));
    fireEvent.click(screen.getByRole('option', { name: 'Week' }));
    expect(latest[0]!.config).toEqual({ timezone: 'Mars/Olympus', kinds: ['weekly'] });
  });

  it('a valid config does not block Save; a disabled policy is not checked', () => {
    expect(policiesConfigError([{ type: 'quota-throttle', enabled: true, config: { dayCap: 80, kinds: ['weekly'], timezone: 'Europe/Rome' } }])).toBeUndefined();
    expect(policiesConfigError([{ type: 'quota-throttle', enabled: false, config: { dayCap: 101 } }])).toBeUndefined();
  });

  it('read-only: every field is disabled', () => {
    render(<ReadOnlyFieldset readOnly><Harness initial={[qt({ dayCap: 80 })]} /></ReadOnlyFieldset>);
    for (const i of screen.getAllByRole('spinbutton')) expect(i).toBeDisabled();
    for (const s of screen.getAllByRole('switch')) expect(s).toBeDisabled();
  });
});

describe('a policy type the editor has no form for (ROUT-894)', () => {
  it('keeps a decision policy set by CLI as it is while another one is edited', () => {
    const config = { mode: 'models', model: 'typesafe/jev-latest', minConfidence: 0.4 };
    const decision: PolicyItem = { internalId: mkPolicyId(), type: 'decision', enabled: true, config };
    render(<MemoryRouter><Harness initial={[decision, ctx()]} /></MemoryRouter>);
    fireEvent.click(screen.getByRole('switch'));
    expect(latest[0]).toEqual(decision);
  });
  it('keeps the intents of a decision policy in mode intents while another one is edited (ROUT-895)', () => {
    const config = { mode: 'intents', model: 'typesafe/jev-latest', intents: { 'customer support': { examples: ['refund'], candidate_models: ['openai/gpt-4o'] } } };
    const decision: PolicyItem = { internalId: mkPolicyId(), type: 'decision', enabled: true, config };
    render(<MemoryRouter><Harness initial={[decision, ctx()]} /></MemoryRouter>);
    fireEvent.click(screen.getByRole('switch'));
    expect(latest[0]).toEqual(decision);
  });
});

describe('a new AI routing policy names no model: it inherits the router\'s (ROUT-1120, L12)', () => {
  const models = [{ id: 'on', provider: 'p' }] as never;
  function Add({ ids }: { ids: string[] }) {
    const [policies, setPolicies] = useState<PolicyItem[]>([]);
    latest = policies;
    return <RoutingPoliciesEditor policies={policies} setPolicies={setPolicies} models={models} modelsState="loaded" llmDefaults={{ routingModelId: ids[0]!, fallbackModelIds: ids.slice(1) }} />;
  }
  const addLlm = () => {
    fireEvent.click(screen.getByRole('combobox'));
    fireEvent.click(screen.getByRole('option', { name: /ai routing|llm/i }));
  };
  it('copies nothing from the router and shows the router list as inherited', () => {
    render(<Add ids={['on', 'x']} />);
    addLlm();
    expect(latest[0]!.config).toEqual({ autoRouting: true });
    expect(screen.getByTestId('llm-inherited')).toBeTruthy();
    expect(screen.getByTestId('llm-fallback').querySelectorAll('[role="combobox"]')).toHaveLength(2);
  });
  it('a router with no routing model: one empty row and nothing inherited', () => {
    render(<Add ids={['']} />);
    addLlm();
    expect(screen.queryByTestId('llm-inherited')).toBeNull();
    expect(screen.getByTestId('llm-fallback').querySelectorAll('[role="combobox"]')).toHaveLength(1);
  });
});

describe('model-preference required (ROUT-904)', () => {
  const pref = (config?: Record<string, unknown>): PolicyItem => ({ internalId: mkPolicyId(), type: 'model-preference', enabled: true, ...(config && { config }) });
  const select = () => screen.getByRole('combobox', { name: 'When the client picks a model' });
  const pick = (label: RegExp) => { fireEvent.click(select()); fireEvent.click(screen.getByRole('option', { name: label })); };

  it('prefers by default and keeps the bonus in Advanced settings', () => {
    render(<Harness initial={[pref()]} />);
    expect(select().textContent).toContain('Prefer');
    expect(screen.queryByRole('spinbutton')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Advanced settings' }));
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Bonus (0–1)' }), { target: { value: '0.8' } });
    expect(latest[0]!.config).toEqual({ bonus: 0.8 });
  });

  it('stores required, hides the bonus, and reads it back', () => {
    render(<Harness initial={[pref({ bonus: 0.8 })]} />);
    pick(/only/i);
    expect(latest[0]!.config).toEqual({ bonus: 0.8, required: true });
    expect(screen.queryByRole('button', { name: 'Advanced settings' })).toBeNull();
    pick(/prefer/i);
    expect(latest[0]!.config!.required).toBeUndefined();
  });
});

describe('chat and embedding selectors do not mix (ROUT-899)', () => {
  const models = [{ id: 'chat', provider: 'p' }, { id: 'emb', provider: 'p', capabilities: { embedding: true } }] as never;
  const offered = (type: 'llm' | 'semantic-intent', testId: string) => {
    render(<RoutingPoliciesEditor policies={[{ internalId: mkPolicyId(), type, enabled: true, config: {} }]} setPolicies={() => {}} models={models} modelsState="loaded" />);
    fireEvent.click(screen.getByTestId(testId).querySelector('[role="combobox"]')!);
    return screen.getAllByRole('option').map(o => o.textContent);
  };
  it('the llm policy offers no embedding model', () => { expect(offered('llm', 'llm-fallback')).toEqual(['chatp']); });
  it('the semantic-intent policy offers embedding models only', () => { expect(offered('semantic-intent', 'sem-fallback')).toEqual(['embp']); });
});

describe('decision policy form (ROUT-896)', () => {
  const decisionModels = [
    { id: 'typesafe/jev', provider: 'typesafe', capabilities: { decision: true } },
    { id: 'typesafe/ada', provider: 'typesafe', capabilities: { decision: true } },
    { id: 'chat', provider: 'p' },
  ] as never;
  // The form links to the models page when there is no decision model: a router is needed.
  const renderWith = (initial: PolicyItem[], models: never = decisionModels) => {
    let captured: PolicyItem[] = initial;
    const Host = () => {
      const [policies, setPolicies] = useState(initial);
      captured = policies;
      return <RoutingPoliciesEditor policies={policies} setPolicies={setPolicies} models={models} modelsState="loaded" />;
    };
    render(<MemoryRouter><Host /></MemoryRouter>);
    return () => captured;
  };
  const dec = (config?: Record<string, unknown>): PolicyItem => ({ internalId: mkPolicyId(), type: 'decision', enabled: true, ...(config && { config }) });
  const modeButton = (name: 'Models' | 'Intents') => screen.getByRole('button', { name, pressed: false }) as HTMLButtonElement;

  it('is offered among the policy types, with its translated name', () => {
    renderWith([]);
    fireEvent.click(screen.getByRole('combobox', { name: /add a policy/i }));
    expect(screen.getAllByRole('option').some(o => o.textContent?.startsWith('Decision policy'))).toBe(true);
  });

  it('a new policy picks no mode: neither button is pressed and the model is the only setting in view', () => {
    renderWith([dec()]);
    expect(screen.getByTestId('decision-mode-0').querySelectorAll('[aria-pressed="true"]')).toHaveLength(0);
    expect(screen.getByText('Choose how the model judges the request.')).toBeTruthy();
  });

  it('stores the mode when the operator picks one, and reflects it', () => {
    const get = renderWith([dec({ model: 'typesafe/jev' })]);
    fireEvent.click(modeButton('Intents'));
    expect(get()[0]!.config).toEqual({ model: 'typesafe/jev', mode: 'intents' });
    expect(screen.getByTestId('decision-intents-0')).toBeTruthy();
    fireEvent.click(modeButton('Models'));
    expect(get()[0]!.config).toEqual({ model: 'typesafe/jev', mode: 'models' });
  });

  it('the decision model is one choice from the decision models only', () => {
    renderWith([dec()]);
    fireEvent.click(screen.getByRole('combobox', { name: 'Model' }));
    const offered = screen.getAllByRole('option').map(o => o.textContent);
    expect(offered).toHaveLength(2);
    expect(offered.every(o => o!.startsWith('typesafe/'))).toBe(true);
  });

  it('with no decision model it shows an empty state that leads to the models page, not an empty select', () => {
    renderWith([dec()], [{ id: 'chat', provider: 'p' }] as never);
    expect(screen.queryByRole('combobox', { name: 'Model' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Add a decision model' }).getAttribute('href')).toBe('/dashboard/models/new');
  });

  it('keeps the reserves, the threshold as a percentage and the wait time in Advanced settings', () => {
    const get = renderWith([dec({ model: 'typesafe/jev', mode: 'models' })]);
    expect(screen.queryByRole('spinbutton')).toBeNull();
    openAdvanced();
    fireEvent.click(screen.getByRole('button', { name: 'Add fallback model' }));
    expect(get()[0]!.config).toEqual({ model: 'typesafe/jev', mode: 'models', fallbackModelIds: ['typesafe/ada'] });
    const [confidence, timeout] = screen.getAllByRole('spinbutton') as HTMLInputElement[];
    fireEvent.change(confidence!, { target: { value: '45' } });
    expect(get()[0]!.config).toMatchObject({ minConfidence: 0.45 });
    fireEvent.change(timeout!, { target: { value: '4000' } });
    expect(get()[0]!.config).toMatchObject({ timeoutMs: 4000 });
    fireEvent.change(confidence!, { target: { value: '' } });
    expect(get()[0]!.config!.minConfidence).toBeUndefined();
  });

  it('intents mode reuses the shared intents editor: adding an intent stores it with no candidate yet', () => {
    const get = renderWith([dec({ model: 'typesafe/jev', mode: 'intents' })]);
    const addIntent = screen.getByPlaceholderText('Add intent and press Enter…');
    fireEvent.change(addIntent, { target: { value: 'Customer Support' } });
    fireEvent.keyDown(addIntent, { key: 'Enter' });
    expect(get()[0]!.config!.intents).toEqual({ customer_support: { examples: [], candidate_models: [] } });
    expect(screen.getByTestId('intent-card-customer_support')).toBeTruthy();
  });

  it('shows the egress notice of the decision model', () => {
    renderWith([dec({ model: 'typesafe/jev', mode: 'models' })]);
    expect(screen.getByText(/external service/i)).toBeTruthy();
  });

  it('a local Ollama decision model gets the via-chat notice, not the third-party one (ROUT-1016)', async () => {
    renderWith([dec({ model: 'ollama/qwen', mode: 'models' })], [{ id: 'ollama/qwen', provider: 'ollama', capabilities: { decision: true } }] as never);
    expect(await screen.findByText(/answers through a chat provider/)).toBeTruthy();
    expect(screen.queryByText(/external service/i)).toBeNull();
  });
});

describe('decision policy: what is missing, said where it is (ROUT-896)', () => {
  const item = (config: Record<string, unknown>): PolicyItem => ({ internalId: mkPolicyId(), type: 'decision', enabled: true, config });
  const incomplete = { model: 'typesafe/jev', mode: 'intents', intents: { refunds: { examples: [], candidate_models: [] } } };

  it('lists each missing piece with its field', () => {
    expect(decisionPolicyProblems(undefined).map(p => p.field)).toEqual(['model', 'mode']);
    expect(decisionPolicyProblems({ model: 'm', mode: 'intents' }).map(p => p.field)).toEqual(['intents']);
    expect(decisionPolicyProblems(incomplete).map(p => [p.field, p.intent])).toEqual([['examples', 'refunds'], ['models', 'refunds']]);
    expect(decisionPolicyProblems({ model: 'm', mode: 'models' })).toEqual([]);
  });

  it('translates the 400 of the service into field and reason', () => {
    const err = Object.assign(new Error('Invalid decision policy config'), { fields: [
      { path: 'policies[0].config.mode', message: 'x' },
      { path: 'policies[0].config.intents.refunds.candidate_models', message: 'x' },
      { path: 'policies[0].config.timeoutMs', message: 'x' },
    ] });
    const decision = [{ type: 'decision', enabled: true, config: {} }] as const;
    expect(policyErrorText(i18n.t, err, decision)).toBe('Decision policy: choose how the model judges (Models / Intents). Intent refunds: choose at least one candidate model. Decision policy: the value of timeoutMs is not valid.');
    expect(policyErrorText(i18n.t, new Error('other'), decision)).toBeUndefined();
  });

  it('says the 400 on an inertia entry as inertia, never as the decision policy', () => {
    const err = Object.assign(new Error('Invalid policy config'), { fields: [{ path: 'policies[1].config.mode', message: 'mode is required' }] });
    const legacy = [{ type: 'health', enabled: true }, { type: 'inertia', enabled: true, config: { ttlMinutes: 5 } }];
    expect(policyErrorText(i18n.t, err, legacy)).toBe('Inertia policy: Choose a mode to turn the policy on.');
    expect(policyErrorText(i18n.t, err, [legacy[0]!, { type: 'inertia', enabled: true, config: { mode: 'foo' } }])).toBe('Inertia policy: Choose one of the listed modes.');
    // Another policy type at that index: the service message stays as it is.
    expect(policyErrorText(i18n.t, err, [legacy[0]!, { type: 'health', enabled: true }])).toBeUndefined();
  });

  it('shows the errors next to the fields, and picks the intent models in the card on a profile', () => {
    let captured: PolicyItem[] = [];
    const Host = () => {
      const [policies, setPolicies] = useState([item(incomplete)]);
      captured = policies;
      return <RoutingPoliciesEditor policies={policies} setPolicies={setPolicies} models={[{ id: 'p/chat', provider: 'p' }] as never} modelsState="loaded" pickIntentModels />;
    };
    render(<MemoryRouter><Host /></MemoryRouter>);
    expect(screen.getByText(/Intent refunds: add at least one example/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Candidate models: refunds' }));
    fireEvent.click(screen.getByRole('option', { name: /p\/chat/ }));
    expect((captured[0]!.config as typeof incomplete).intents.refunds.candidate_models).toEqual(['p/chat']);
  });
});

describe('AI routing policy: inherited reserves and time budget (ROUT-1120)', () => {
  const models = [{ id: 'a', provider: 'p' }, { id: 'b', provider: 'p' }, { id: 'c', provider: 'p' }] as never;
  function Inherit({ initial }: { initial: PolicyItem[] }) {
    const [policies, setPolicies] = useState(initial);
    latest = policies;
    return <RoutingPoliciesEditor policies={policies} setPolicies={setPolicies} models={models} modelsState="loaded" llmDefaults={{ routingModelId: 'a', fallbackModelIds: ['b', 'c'] }} />;
  }
  const llm = (config?: Record<string, unknown>): PolicyItem => ({ internalId: mkPolicyId(), type: 'llm', enabled: true, ...(config && { config }) });

  it('a policy with no list of its own shows the router list as inherited and saves nothing until it is edited', () => {
    render(<Inherit initial={[llm({ autoRouting: true })]} />);
    expect(screen.getByTestId('llm-inherited')).toBeTruthy();
    expect(screen.getByTestId('llm-fallback').querySelectorAll('[role="combobox"]')).toHaveLength(3);
    expect(latest[0]!.config).toEqual({ autoRouting: true });
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove model' })[2]!);
    expect(latest[0]!.config).toMatchObject({ routingModelId: 'a', fallbackModelIds: ['b'] });
  });

  it('a policy with its own list does not claim to inherit', () => {
    render(<Inherit initial={[llm({ routingModelId: 'a', fallbackModelIds: [] })]} />);
    expect(screen.queryByTestId('llm-inherited')).toBeNull();
    expect(screen.getByTestId('llm-fallback').querySelectorAll('[role="combobox"]')).toHaveLength(1);
  });

  it('the time budget lives in Advanced settings, is stored in ms and emptied back to the per-model timeouts', () => {
    render(<Inherit initial={[llm({ routingModelId: 'a', fallbackModelIds: [] })]} />);
    expect(screen.queryByTestId('llm-timeout')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Advanced settings' }));
    fireEvent.change(screen.getByTestId('llm-timeout'), { target: { value: '8000' } });
    expect(latest[0]!.config).toMatchObject({ timeoutMs: 8000 });
    fireEvent.change(screen.getByTestId('llm-timeout'), { target: { value: '' } });
    expect(latest[0]!.config!.timeoutMs).toBeUndefined();
  });

  it('opens the advanced settings by itself when a time budget is set', () => {
    render(<Inherit initial={[llm({ routingModelId: 'a', fallbackModelIds: [], timeoutMs: 5000 })]} />);
    expect((screen.getByTestId('llm-timeout') as HTMLInputElement).value).toBe('5000');
  });

  it('a time budget out of range or not whole is flagged and blocks the save', () => {
    const bad = [llm({ routingModelId: 'a', fallbackModelIds: [], timeoutMs: 499 })];
    render(<Inherit initial={bad} />);
    expect(screen.getByTestId('llm-timeout').getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByText('Enter a whole number of milliseconds between 500 and 120000.')).toBeTruthy();
    expect(policiesConfigError(bad as never)).toBe('common.routingPolicies.llmTimeoutRange');
    expect(policiesConfigError([llm({ timeoutMs: 120000 })] as never)).toBeUndefined();
    expect(policiesConfigError([{ ...llm({ timeoutMs: 1 }), enabled: false }] as never)).toBeUndefined();
  });
});

describe('inertia card (ROUT-1263)', () => {
  const inr = (config?: Record<string, unknown>, enabled = true): PolicyItem => ({ internalId: mkPolicyId(), type: 'inertia', enabled, ...(config && { config }) });
  const addOptions = () => { fireEvent.click(screen.getByRole('combobox', { name: 'Add a policy...' })); return screen.getAllByRole('option').map(o => o.textContent ?? ''); };

  it('can be added on routers and profiles (default types), never with the orchestrator types', () => {
    const { unmount } = render(<Harness initial={[]} />);
    expect(addOptions().some(o => o.startsWith('Inertia'))).toBe(true);
    unmount();
    render(<RoutingPoliciesEditor policies={[]} setPolicies={() => {}} models={[]} modelsState="loaded" allowedTypes={ORCHESTRATOR_POLICY_TYPES} kind="orchestrator" />);
    expect(addOptions().some(o => o.startsWith('Inertia'))).toBe(false);
  });

  it('shows the mode in front as segments with no preselection: Save blocked until a mode is picked (ROUT-1266, ROUT-1271, L12)', () => {
    render(<Harness initial={[inr()]} />);
    const radios = screen.getAllByRole('radio');
    expect(radios.map(r => r.getAttribute('aria-checked'))).toEqual(['false', 'false']);
    expect(radios.map(r => r.textContent)).toEqual(['Never change the model in the conversation', 'Change only if the saving beats the cost']);
    expect(screen.getByText('Choose what to do with the model that served the conversation.')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Choose a mode to turn the policy on.');
    expect(screen.queryByTestId('inertia-advanced-0')).toBeNull();
    expect(screen.queryAllByRole('spinbutton')).toHaveLength(0);
    expect(policiesConfigError(latest)).toBe('common.routingPolicies.inertia.errors.modeRequired');
    expect(policiesConfigError([{ type: 'inertia', enabled: false }])).toBeUndefined();
    fireEvent.click(screen.getByRole('radio', { name: /saving beats/ }));
    expect(latest[0]!.config).toEqual({ mode: 'savings' });
    expect(screen.getByRole('radio', { name: /saving beats/ })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText(/Changes model only when the expected saving repays/)).toBeInTheDocument();
    expect(policiesConfigError(latest)).toBeUndefined();
    expect(screen.queryByText('Choose what to do with the model that served the conversation.')).toBeNull();
  });

  it('a stored entry on without a mode asks for the choice again (ROUT-1266, L12)', () => {
    render(<Harness initial={[inr({ ttlMinutes: 5 })]} />);
    expect(screen.getAllByRole('radio').map(r => r.getAttribute('aria-checked'))).toEqual(['false', 'false']);
    expect(screen.getByRole('alert')).toHaveTextContent('Choose a mode to turn the policy on.');
    expect(latest[0]!.config?.mode).toBeUndefined();
    expect(policiesConfigError(latest)).toBe('common.routingPolicies.inertia.errors.modeRequired');
  });

  it('under `always` the closed Advanced settings hold only the duration, with its hint and default placeholder', () => {
    render(<Harness initial={[inr({ mode: 'always' })]} />);
    expect(screen.getByTestId('inertia-advanced-0')).toBeInTheDocument();
    expect(screen.queryAllByRole('spinbutton')).toHaveLength(0);
    expect(screen.queryByTestId('inertia-curve-0')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /advanced/i }));
    const inputs = screen.getAllByRole('spinbutton') as HTMLInputElement[];
    expect(inputs).toHaveLength(1);
    expect(inputs[0]!.placeholder).toBe('5');
    expect(screen.getByText('How long the model is kept after the last call.')).toBeInTheDocument();
    fireEvent.change(inputs[0]!, { target: { value: '10' } });
    expect(latest[0]!.config).toEqual({ mode: 'always', ttlMinutes: 10 });
    fireEvent.change(inputs[0]!, { target: { value: '' } });
    expect(JSON.parse(JSON.stringify(latest[0]!.config))).toEqual({ mode: 'always' });
  });

  it('under `savings` the closed Advanced settings hold the three parameters and the curve', () => {
    render(<Harness initial={[inr({ mode: 'savings' })]} />);
    expect(screen.queryAllByRole('spinbutton')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: /advanced/i }));
    const inputs = screen.getAllByRole('spinbutton') as HTMLInputElement[];
    expect(inputs.map(i => i.placeholder)).toEqual(['5', '100000', '1']);
    expect(screen.getByTestId('inertia-curve-0')).toBeInTheDocument();
  });

  it('opens by itself with a custom value; the curve follows the full-strength context', () => {
    render(<Harness initial={[inr({ mode: 'savings', fullStrengthTokens: 50_000 })]} />);
    expect(screen.getAllByRole('spinbutton')).toHaveLength(3);
    const curve = screen.getByTestId('inertia-curve-0');
    expect(curve).toHaveTextContent('50,000');
    fireEvent.change(screen.getByRole('spinbutton', { name: /full strength/i }), { target: { value: '200000' } });
    expect(curve).toHaveTextContent('200,000');
    expect(curve).toHaveAttribute('data-points', '0,0.25,0.5,0.75,1,1,1,1,1');
  });

  it('switching modes keeps the hidden parameters: savings to always to savings keeps expectedCalls (ROUT-1266)', () => {
    render(<Harness initial={[inr({ mode: 'savings', expectedCalls: 7 })]} />);
    fireEvent.click(screen.getByRole('radio', { name: /Never change/ }));
    expect(latest[0]!.config).toEqual({ mode: 'always', expectedCalls: 7 });
    expect((screen.getAllByRole('spinbutton') as HTMLInputElement[]).map(i => i.placeholder)).toEqual(['5']);
    fireEvent.click(screen.getByRole('radio', { name: /saving beats/ }));
    expect(latest[0]!.config).toEqual({ mode: 'savings', expectedCalls: 7 });
  });

  it('an invalid hidden parameter still blocks Save, shown with the field name (ROUT-1266, L3)', () => {
    render(<Harness initial={[inr({ mode: 'always', expectedCalls: 0 })]} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Expected calls');
    expect(policiesConfigError(latest)).toBe('common.routingPolicies.inertia.errors.invalid');
  });

  it('an unknown stored mode selects no segment and reports it invalid (ROUT-1266)', () => {
    render(<Harness initial={[inr({ mode: 'foo' })]} />);
    expect(screen.getAllByRole('radio').map(r => r.getAttribute('aria-checked'))).toEqual(['false', 'false']);
    expect(screen.getByRole('alert')).toHaveTextContent('Choose one of the listed modes.');
    expect(policiesConfigError(latest)).toBe('common.routingPolicies.inertia.errors.invalid');
    expect(screen.queryByTestId('inertia-advanced-0')).toBeNull();
  });

  it('with no choice the keyboard starts from the first segment (ROUT-1266)', () => {
    render(<Harness initial={[inr()]} />);
    const first = screen.getAllByRole('radio')[0]!;
    first.focus();
    fireEvent.keyDown(first, { key: 'ArrowRight' });
    expect(latest[0]!.config).toEqual({ mode: 'always' });
  });

  it('ttlMinutes 0: translated error under the field, Save blocked; disabled policy not checked', () => {
    render(<Harness initial={[inr({ mode: 'always', ttlMinutes: 0 })]} />);
    const ttl = screen.getByRole('spinbutton', { name: /cache duration/i });
    expect(ttl).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent('Cache duration (minutes) must be between 1 and 60.');
    expect(policiesConfigError(latest)).toBe('common.routingPolicies.inertia.errors.invalid');
    fireEvent.change(ttl, { target: { value: '5' } });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(policiesConfigError(latest)).toBeUndefined();
    expect(policiesConfigError([{ type: 'inertia', enabled: false, config: { ttlMinutes: 0 } }])).toBeUndefined();
  });

  it('read only: the saved choice is shown, the segments and the parameters are disabled (ROUT-1266)', () => {
    render(<ReadOnlyFieldset readOnly><Harness initial={[inr({ mode: 'savings' })]} /></ReadOnlyFieldset>);
    expect(screen.getByRole('radio', { name: /saving beats/ })).toHaveAttribute('aria-checked', 'true');
    for (const r of screen.getAllByRole('radio')) expect(r).toBeDisabled();
    const inputs = screen.getAllByRole('spinbutton');
    expect(inputs).toHaveLength(3);
    for (const i of inputs) expect(i).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Remove policy' })).toBeDisabled();
    // The add-policy picker is not a native control, so the read-only fieldset does not reach it (ROUT-1215).
    expect(screen.getByRole('combobox', { name: /add a policy/i })).toHaveAttribute('aria-disabled', 'true');
  });

  it('the shown problems come from the shared validator (same rule as API and CLI)', () => {
    expect(inertiaProblems({ enabled: true, config: { expectedCalls: 1.5, mode: 'x', tll: 1 } }).map(p => p.key)).toEqual([
      'common.routingPolicies.windowPacing.errors.unknownKey', 'common.routingPolicies.inertia.errors.invalidMode', 'common.routingPolicies.inertia.errors.notAnInteger',
    ]);
  });
});

describe('policy order buttons', () => {
  const three = () => [ctx({ a: 1 }), { internalId: mkPolicyId(), type: 'health', enabled: true } as PolicyItem, { internalId: mkPolicyId(), type: 'cheapest', enabled: true } as PolicyItem];

  it('moves a policy down and up with the same result as moveItem; ends are disabled', () => {
    const initial = three();
    render(<Harness initial={initial} />);
    const down = screen.getAllByRole('button', { name: /move .*down/i });
    const up = screen.getAllByRole('button', { name: /move .*up/i });
    expect(up[0]).toBeDisabled();
    expect(down[2]).toBeDisabled();
    fireEvent.click(down[0]!);
    expect(latest.map(p => p.type)).toEqual(['health', 'context', 'cheapest']);
    expect(latest[1]!.config).toEqual({ a: 1 });
    fireEvent.click(screen.getAllByRole('button', { name: /move .*up/i })[1]!);
    expect(latest.map(p => p.type)).toEqual(['context', 'health', 'cheapest']);
  });

  it('disables the buttons when read-only', () => {
    render(<ReadOnlyFieldset readOnly><Harness initial={three()} /></ReadOnlyFieldset>);
    screen.getAllByRole('button', { name: /move .*(up|down)/i }).forEach(b => expect(b).toBeDisabled());
  });
});

describe('policy order: handle drag and buttons give the same array (ROUT-1346)', () => {
  const three = () => ['health', 'cheapest', 'context'].map(type => ({ internalId: mkPolicyId(), type, enabled: true }) as PolicyItem);
  const rows = () => Array.from(document.querySelectorAll('li.sortable-row'));

  it('dragging the handle of the first row onto the last gives what the buttons give', () => {
    const initial = three();
    const { unmount } = render(<MemoryRouter><Harness initial={initial} /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Move item 1 down' }));
    fireEvent.click(screen.getByRole('button', { name: 'Move item 2 down' }));
    const byButtons = latest.map(p => p.type);
    unmount();
    render(<MemoryRouter><Harness initial={initial} /></MemoryRouter>);
    fireEvent.mouseDown(rows()[0]!.querySelector('.sortable-handle')!);
    fireEvent.dragOver(rows()[2]!);
    fireEvent.drop(rows()[2]!);
    expect(latest.map(p => p.type)).toEqual(byButtons);
    expect(byButtons).toEqual(['cheapest', 'context', 'health']);
  });

  it('first row cannot go up, last cannot go down', () => {
    render(<MemoryRouter><Harness initial={three()} /></MemoryRouter>);
    expect(screen.getByRole('button', { name: 'Move item 1 up' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Move item 3 down' })).toBeDisabled();
  });
});

describe('registry cache of the routing memory (ROUT-1410)', () => {
  const llmP = (config?: Record<string, unknown>): PolicyItem => ({ internalId: mkPolicyId(), type: 'llm', enabled: true, ...(config && { config }) });
  const select = () => screen.getByRole('combobox', { name: 'Registry cache' });
  const pick = (label: string) => { fireEvent.click(select()); fireEvent.click(screen.getByRole('option', { name: label })); };

  it('is hidden while memory is off', () => {
    render(<MemoryRouter><Harness initial={[llmP()]} /></MemoryRouter>);
    openAdvanced();
    expect(screen.queryByRole('combobox', { name: 'Registry cache' })).toBeNull();
  });

  it('shows Off when the value is missing or explicit off', () => {
    const { unmount } = render(<MemoryRouter><Harness initial={[llmP({ memory: true })]} /></MemoryRouter>);
    openAdvanced();
    expect(select().textContent).toContain('Off');
    unmount();
    render(<MemoryRouter><Harness initial={[llmP({ memory: true, memoryCacheTtl: 'off' })]} /></MemoryRouter>);
    openAdvanced();
    expect(select().textContent).toContain('Off');
  });

  it('writes the chosen ttl and drops the key on Off', () => {
    render(<MemoryRouter><Harness initial={[llmP({ memory: true })]} /></MemoryRouter>);
    openAdvanced();
    pick('5 minutes');
    expect(latest[0]!.config).toEqual({ memory: true, memoryCacheTtl: '5m' });
    pick('1 hour');
    expect(latest[0]!.config!.memoryCacheTtl).toBe('1h');
    pick('Off');
    expect(JSON.stringify(latest[0]!.config)).not.toContain('memoryCacheTtl');
  });

  it('turning memory off removes the stored ttl', () => {
    render(<MemoryRouter><Harness initial={[llmP({ memory: true, memoryCacheTtl: '5m' })]} /></MemoryRouter>);
    openAdvanced();
    fireEvent.click(screen.getByRole('switch', { name: /memory/i }));
    expect(latest[0]!.config!.memoryCacheTtl).toBeUndefined();
    expect(latest[0]!.config!.memory).toBe(false);
  });

  it('is disabled for a read-only user', () => {
    render(<MemoryRouter><ReadOnlyFieldset readOnly><Harness initial={[llmP({ memory: true, memoryCacheTtl: '1h' })]} /></ReadOnlyFieldset></MemoryRouter>);
    openAdvanced();
    expect(select().getAttribute('aria-disabled')).toBe('true');
  });
});
