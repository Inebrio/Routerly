import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { CallConfigEditor, CallSkippedText, callConfigError } from './CallConfigEditor';
import { getModels } from '../api';

let canReadModels = true;
vi.mock('../AuthContext', () => ({ useAuth: () => ({ can: (p: string) => p !== 'model:read' || canReadModels }) }));

vi.mock('../api', () => ({
  getModels: vi.fn(() => Promise.resolve([
    { id: 'openai/gpt-5-nano', provider: 'openai', enabled: true },
    { id: 'local/decider', provider: 'local', enabled: true, capabilities: { decision: true } },
    { id: 'typesafe/jev', provider: 'typesafe', enabled: true, capabilities: { decision: true } },
  ])),
  getProviderDescriptors: vi.fn(() => Promise.resolve([
    { id: 'local', label: 'Local', nativeCapabilities: {} },
    { id: 'typesafe', label: 'TypeSafe', nativeCapabilities: { decision: true } },
  ])),
}));

const on = { enabled: true, tiers: { low: { effort: 'low' as const } } };

describe('callConfigError', () => {
  it('accepts undefined and a valid config', () => {
    expect(callConfigError(undefined)).toBeNull();
    expect(callConfigError(on)).toBeNull();
  });
  it('rejects out-of-range max tokens and inverted thresholds', () => {
    expect(callConfigError({ enabled: true, tiers: { low: { maxOutputTokens: 5 } } })).toBe('invalid_max_output_tokens');
    expect(callConfigError({ enabled: true, tiers: {}, thresholds: { mediumFromTokens: 20000 } })).toBe('invalid_thresholds');
  });
});

const simpleOn = { enabled: true, policies: [{ type: 'tokens' as const, enabled: true }], tiers: { low: { effort: 'low' as const }, medium: { effort: 'medium' as const }, high: { effort: 'high' as const } } };
const openAdvanced = () => fireEvent.click(screen.getByRole('button', { name: 'Advanced settings' }));
const llmCfg = (config: object = { model: 'openai/gpt-5-nano' }) => ({ ...simpleOn, policies: [{ type: 'llm' as const, enabled: true, config }, { type: 'tokens' as const, enabled: true }] });

describe('CallConfigEditor — comprehension (ROUT-841, ROUT-865)', () => {
  it('thresholds and their one-line note live in the advanced settings, under the input-tokens policy being on', () => {
    const { unmount } = render(<CallConfigEditor value={{ ...simpleOn, thresholds: { mediumFromTokens: 3000 } }} onChange={vi.fn()} />);
    expect(screen.queryByLabelText('Medium from (input tokens)')).toBeNull();
    openAdvanced();
    expect(within(screen.getByTestId('call-config-advanced-tokens')).getByLabelText('Medium from (input tokens)')).toHaveValue(3000);
    expect(screen.getByTestId('call-config-output-thresholds')).toHaveTextContent('Below medium: low');
    unmount();
    render(<CallConfigEditor value={{ ...simpleOn, policies: [{ type: 'tokens', enabled: false }] }} onChange={vi.fn()} />);
    openAdvanced();
    expect(screen.queryByTestId('call-config-advanced-tokens')).toBeNull();
  });
  it('the output-token preview field appears only when output thresholds are set', () => {
    const { unmount } = render(<CallConfigEditor value={simpleOn} onChange={vi.fn()} />);
    expect(screen.queryByLabelText('Output tokens requested by the example request')).toBeNull();
    unmount();
    render(<CallConfigEditor value={{ ...simpleOn, thresholds: { highFromOutputTokens: 16000 } }} onChange={vi.fn()} />);
    expect(screen.getByLabelText('Output tokens requested by the example request')).toBeInTheDocument();
  });
  it('preview follows tools: a small request with tools is Medium', () => {
    render(<CallConfigEditor value={simpleOn} onChange={vi.fn()} />);
    expect(screen.getByTestId('call-config-preview-result')).toHaveTextContent('tier Low');
    fireEvent.click(screen.getByRole('switch', { name: /with tools/i }));
    expect(screen.getByTestId('call-config-preview-result')).toHaveTextContent('tier Medium');
    expect(screen.getByTestId('call-config-preview-result')).toHaveTextContent('Effort medium');
  });
  it('no level block exists any more: no tier panels, no field labelled by level', () => {
    const { container } = render(<CallConfigEditor value={simpleOn} onChange={vi.fn()} />);
    expect(container.querySelector('[data-testid^="call-config-tier-"]')).toBeNull();
    expect(container.querySelector('.call-config-tiers, .call-config-tier')).toBeNull();
    for (const el of screen.queryAllByRole('spinbutton')) expect(el.getAttribute('aria-label') ?? '').not.toMatch(/^(Low|Medium|High) /);
  });
});

describe('CallConfigEditor', () => {
  it('shows the disabled empty state when untouched and emits enabled:true on toggle', () => {
    const onChange = vi.fn();
    render(<CallConfigEditor value={undefined} onChange={onChange} />);
    expect(screen.getByTestId('call-config-editor')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('switch', { name: /enable call configuration/i }));
    expect(onChange).toHaveBeenCalledWith({ enabled: true, tiers: {}, fixedEffortPerTask: true, policies: [{ type: 'tokens', enabled: false }, { type: 'llm', enabled: false }, { type: 'decision', enabled: false }] });
  });

  it('no policy is on at first opening (ROUT-306): three switches off, the warning and the preview say the request is not modified', () => {
    const { policies: _p, ...noPolicies } = simpleOn;
    render(<CallConfigEditor value={noPolicies} onChange={vi.fn()} />);
    for (const name of [/^Input tokens/, /^AI assessment/, /^Decision model/]) expect(screen.getByRole('switch', { name })).not.toBeChecked();
    expect(screen.getByTestId('call-config-no-policy')).toHaveTextContent('No policy is enabled: the request is not modified.');
    expect(screen.getByTestId('call-config-preview-result')).toHaveTextContent('No policy is enabled: the request is not modified.');
  });

  it('a stored config on without policies (hand-edited file): any change saves the three policies explicitly, all off', () => {
    const { policies: _p, ...noPolicies } = simpleOn;
    const onChange = vi.fn();
    render(<CallConfigEditor value={{ ...noPolicies, thresholds: { mediumFromTokens: 100 } }} onChange={onChange} />);
    fireEvent.click(screen.getByRole('switch', { name: /^Apply Verbosity/ }));
    expect(onChange.mock.calls[0]![0].policies).toEqual([{ type: 'tokens', enabled: false }, { type: 'llm', enabled: false }, { type: 'decision', enabled: false }]);
  });

  it('disabling keeps the data', () => {
    const onChange = vi.fn();
    render(<CallConfigEditor value={simpleOn} onChange={onChange} />);
    fireEvent.click(screen.getByRole('switch', { name: /enable call configuration/i }));
    expect(onChange).toHaveBeenCalledWith({ ...simpleOn, enabled: false });
  });

  it('Apply switches write the same tiers as before: effort off -> keys absent', () => {
    const onChange = vi.fn();
    render(<CallConfigEditor value={simpleOn} onChange={onChange} />);
    expect(screen.getByRole('switch', { name: /^Apply Effort/ })).toBeChecked();
    expect(screen.getByRole('switch', { name: /^Apply Verbosity/ })).not.toBeChecked();
    fireEvent.click(screen.getByRole('switch', { name: /^Apply Verbosity/ }));
    expect(onChange.mock.calls[0]![0].tiers).toEqual({ low: { effort: 'low', verbosity: 'low' }, medium: { effort: 'medium', verbosity: 'medium' }, high: { effort: 'high', verbosity: 'high' } });
    fireEvent.click(screen.getByRole('switch', { name: /^Apply Effort/ }));
    expect(onChange.mock.calls[1]![0].tiers).toEqual({});
  });

  it('output cap: switch on gives a from/to range stored as low=min, medium=mean, high=max', () => {
    const onChange = vi.fn();
    const { rerender } = render(<CallConfigEditor value={simpleOn} onChange={onChange} />);
    fireEvent.click(screen.getByRole('switch', { name: /^Apply Max output tokens/ }));
    const next = onChange.mock.calls[0]![0];
    expect(next.tiers.low.maxOutputTokens).toBe(256);
    expect(next.tiers.high.maxOutputTokens).toBe(4096);
    rerender(<CallConfigEditor value={next} onChange={onChange} />);
    expect(screen.getByTestId('call-config-hardcap')).toHaveTextContent('Hard limit');
    openAdvanced();
    fireEvent.change(screen.getByLabelText('To (tokens)'), { target: { value: '8000' } });
    expect(onChange.mock.calls[1]![0].tiers.high.maxOutputTokens).toBe(8000);
    expect(onChange.mock.calls[1]![0].tiers.medium.maxOutputTokens).toBe(Math.round((256 + 8000) / 2));
    rerender(<CallConfigEditor value={{ enabled: true, policies: simpleOn.policies, tiers: { low: { maxOutputTokens: 3 }, medium: { maxOutputTokens: 3 }, high: { maxOutputTokens: 3 } } }} onChange={onChange} />);
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });

  it('read-only disables every control and never emits', () => {
    const onChange = vi.fn();
    render(<CallConfigEditor value={llmCfg()} onChange={onChange} readOnly source="profile" />);
    expect(screen.getByRole('switch', { name: /enable call configuration/i })).toBeDisabled();
    screen.getAllByRole('spinbutton').filter(i => !/example request/.test(i.getAttribute('aria-label') ?? '')).forEach(i => expect(i).toBeDisabled());
    screen.getAllByRole('combobox').forEach(c => expect(c).toHaveAttribute('aria-disabled', 'true'));
    openAdvanced();
    screen.getAllByRole('switch').filter(sw => !sw.closest('[data-testid="call-config-preview"]')).forEach(sw => expect(sw).toBeDisabled());
    fireEvent.click(screen.getAllByRole('combobox')[0]!);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('"replace the client value" is a switch on the setting row; off is stored as absence', () => {
    const onChange = vi.fn();
    const { rerender } = render(<CallConfigEditor value={simpleOn} onChange={onChange} />);
    expect(screen.queryByTestId('call-config-override-effort')).toBeNull();
    openAdvanced();
    fireEvent.click(within(screen.getByTestId('call-config-override-effort')).getByRole('switch', { name: 'Effort: Replace the value sent by the client' }));
    expect(onChange).toHaveBeenLastCalledWith({ ...simpleOn, clientValues: { effort: 'override' } });
    rerender(<CallConfigEditor value={{ ...simpleOn, clientValues: { effort: 'override' } }} onChange={onChange} />);
    fireEvent.click(within(screen.getByTestId('call-config-override-effort')).getByRole('switch', { name: 'Effort: Replace the value sent by the client' }));
    expect(onChange).toHaveBeenLastCalledWith({ ...simpleOn, clientValues: {} });
  });

  it('per-level values saved before: notice with the list, switches read-only, "Make automatic" writes the simple form', () => {
    const onChange = vi.fn();
    const old = { enabled: true, policies: simpleOn.policies, tiers: { low: { effort: 'high' as const }, medium: { effort: 'medium' as const }, high: { effort: 'high' as const } } };
    render(<CallConfigEditor value={old} onChange={onChange} />);
    expect(screen.getByTestId('call-config-custom')).toHaveTextContent('Effort');
    expect(screen.getByRole('switch', { name: /^Apply Effort/ })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Make automatic' }));
    expect(onChange.mock.calls[0]![0].tiers).toEqual(simpleOn.tiers);
  });

  it('inherited from a profile: badge, link to the profile', () => {
    render(<MemoryRouter><CallConfigEditor value={simpleOn} onChange={vi.fn()} readOnly source="profile" profileHref="/dashboard/routers/profiles/p1" /></MemoryRouter>);
    expect(screen.getByText('From profile')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Edit profile' })).toHaveAttribute('href', '/dashboard/routers/profiles/p1');
  });

  it('warns about the hard cap only when the output limit is applied', () => {
    const { unmount } = render(<CallConfigEditor value={simpleOn} onChange={vi.fn()} />);
    expect(screen.queryByTestId('call-config-hardcap')).toBeNull();
    unmount();
    render(<CallConfigEditor value={{ ...simpleOn, tiers: { low: { maxOutputTokens: 256 }, medium: { maxOutputTokens: 2176 }, high: { maxOutputTokens: 4096 } } }} onChange={vi.fn()} />);
    expect(screen.getByTestId('call-config-hardcap')).not.toHaveTextContent('finish_reason');
  });
});

describe('CallConfigEditor — policies (ROUT-841, ROUT-865)', () => {
  it('lists the three policies, mechanical first and the others off', () => {
    render(<CallConfigEditor value={simpleOn} onChange={vi.fn()} />);
    const ids = screen.getAllByTestId(/^call-config-policy-(tokens|llm|decision)$/).map(e => e.getAttribute('data-testid'));
    expect(ids).toEqual(['call-config-policy-tokens', 'call-config-policy-llm', 'call-config-policy-decision']);
    expect(screen.getByRole('switch', { name: /^Input tokens/ })).toBeChecked();
    expect(screen.getByRole('switch', { name: /^AI assessment/ })).not.toBeChecked();
    expect(screen.queryByText(/Small chat model|Piccolo modello/)).toBeNull();
  });

  it('enabling a policy emits the whole ordered list', () => {
    const onChange = vi.fn();
    render(<CallConfigEditor value={simpleOn} onChange={onChange} />);
    fireEvent.click(screen.getByRole('switch', { name: /^AI assessment/ }));
    expect(onChange.mock.calls[0]![0].policies).toEqual([
      { type: 'tokens', enabled: true }, { type: 'llm', enabled: true }, { type: 'decision', enabled: false },
    ]);
  });

  it('moving a policy up (same sortable list as the other policies) changes the order and so the weight', () => {
    const onChange = vi.fn();
    render(<CallConfigEditor value={simpleOn} onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'Move item 2 up' }));
    expect(onChange.mock.calls[0]![0].policies.map((p: { type: string }) => p.type)).toEqual(['llm', 'tokens', 'decision']);
  });

  it('a model-based policy asks for a model and blocks saving until chosen', async () => {
    const cfg = { ...simpleOn, policies: [{ type: 'llm' as const, enabled: true }, { type: 'tokens' as const, enabled: true }] };
    render(<CallConfigEditor value={cfg} onChange={vi.fn()} />);
    expect(await screen.findByTestId('call-config-model-llm')).toHaveTextContent('Choose a model');
    expect(callConfigError(cfg)).toBe('policy_model_required');
  });

  it('main model is a select in the foreground; the reserves are an ordered list in the advanced settings (ROUT-306)', () => {
    render(<CallConfigEditor value={llmCfg({ model: 'openai/gpt-5-nano', fallbackModelIds: ['local/other'] })} onChange={vi.fn()} />);
    expect(within(screen.getByTestId('call-config-model-llm')).getByRole('combobox')).toBeInTheDocument();
    expect(screen.queryByTestId('call-config-fallback-llm')).toBeNull();
    openAdvanced();
    const list = within(screen.getByTestId('call-config-fallback-llm'));
    expect(list.queryByText('main')).toBeNull();
    expect(list.getAllByRole('listitem')).toHaveLength(1);
  });

  it('reserves: remove one keeps the main model; an empty list is stored as absence', async () => {
    const onChange = vi.fn();
    render(<CallConfigEditor value={llmCfg({ model: 'openai/gpt-5-nano', fallbackModelIds: ['local/other'] })} onChange={onChange} />);
    openAdvanced();
    await screen.findAllByRole('combobox');
    fireEvent.click(within(screen.getByTestId('call-config-fallback-llm')).getByRole('button', { name: 'Remove model' }));
    expect(onChange.mock.calls[0]![0].policies[0].config).toEqual({ model: 'openai/gpt-5-nano' });
  });

  it('the decision policy has its own main model and reserves', () => {
    render(<CallConfigEditor value={{ ...simpleOn, policies: [{ type: 'decision', enabled: true, config: { model: 'local/decider' } }, { type: 'tokens', enabled: true }] }} onChange={vi.fn()} />);
    expect(screen.getByTestId('call-config-model-decision')).toBeInTheDocument();
    openAdvanced();
    expect(screen.getByTestId('call-config-fallback-decision')).toBeInTheDocument();
  });

  it('says the preview is mechanical only when a model-based policy is on', () => {
    render(<CallConfigEditor value={llmCfg()} onChange={vi.fn()} />);
    expect(screen.getByTestId('call-config-preview-mechanical')).toBeInTheDocument();
  });

  it('advanced settings are closed by default and hold timeout, advanced mode and output thresholds', () => {
    render(<CallConfigEditor value={llmCfg()} onChange={vi.fn()} />);
    const btn = screen.getByRole('button', { name: 'Advanced settings' });
    expect(btn).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('call-config-policy-mode-llm')).toBeNull();
    expect(screen.queryByLabelText('Wait at most (ms)')).toBeNull();
    fireEvent.click(btn);
    expect(btn).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('call-config-policy-mode-llm')).toBeInTheDocument();
    expect(screen.getByLabelText('Wait at most (ms)')).toBeInTheDocument();
    expect(screen.getByTestId('call-config-output-thresholds')).toBeInTheDocument();
  });

  it('advanced settings open by themselves on an error inside them', () => {
    render(<CallConfigEditor value={llmCfg({ model: 'openai/gpt-5-nano', timeoutMs: 10 })} onChange={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Advanced settings' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('a missing model (error outside the advanced section) does not force it open', () => {
    render(<CallConfigEditor value={llmCfg({ model: '' })} onChange={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Advanced settings' })).toHaveAttribute('aria-expanded', 'false');
  });

  it('advanced mode: toggle per model policy, stored as config.mode, help text with the cap range', () => {
    const onChange = vi.fn();
    const cfg = { enabled: true, tiers: { low: { maxOutputTokens: 512 }, medium: { maxOutputTokens: 2256 }, high: { maxOutputTokens: 4000 } }, policies: [{ type: 'llm' as const, enabled: true, config: { model: 'openai/gpt-5-nano' } }, { type: 'tokens' as const, enabled: true }] };
    const { rerender } = render(<CallConfigEditor value={cfg} onChange={onChange} />);
    openAdvanced();
    const toggle = within(screen.getByTestId('call-config-policy-mode-llm')).getByRole('switch');
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    const next = onChange.mock.calls[0]![0];
    expect(next.policies[0]).toEqual({ type: 'llm', enabled: true, config: { model: 'openai/gpt-5-nano', mode: 'values' } });
    rerender(<CallConfigEditor value={next} onChange={onChange} />);
    expect(screen.getByTestId('call-config-policy-mode-llm')).toHaveTextContent('Max output tokens between 512 and 4000');
    fireEvent.click(within(screen.getByTestId('call-config-policy-mode-llm')).getByRole('switch'));
    expect(onChange.mock.calls[1]![0].policies[0]).toEqual({ type: 'llm', enabled: true, config: { model: 'openai/gpt-5-nano' } }); // tier = absence
  });

  it('advanced mode warns when nothing is applied or the cap has a single value', () => {
    const pol = [{ type: 'llm' as const, enabled: true, config: { model: 'openai/gpt-5-nano', mode: 'values' as const } }];
    const { unmount } = render(<CallConfigEditor value={{ enabled: true, tiers: {}, policies: pol }} onChange={vi.fn()} />);
    expect(screen.getByText(/AI assessment is in advanced mode but no setting is applied/)).toBeInTheDocument();
    unmount();
    render(<CallConfigEditor value={{ enabled: true, tiers: { low: { maxOutputTokens: 900 }, medium: { maxOutputTokens: 900 }, high: { maxOutputTokens: 900 } }, policies: pol }} onChange={vi.fn()} />);
    expect(screen.getByText(/same start and end \(900\)/)).toBeInTheDocument();
  });

  it('read-only shows the advanced-mode toggle disabled', () => {
    const pol = [{ type: 'decision' as const, enabled: true, config: { model: 'local/decider', mode: 'values' as const } }];
    render(<CallConfigEditor value={{ ...simpleOn, policies: pol }} onChange={vi.fn()} readOnly />);
    openAdvanced();
    const toggle = within(screen.getByTestId('call-config-policy-mode-decision')).getByRole('switch');
    expect(toggle).toBeChecked();
    expect(toggle).toBeDisabled();
  });

  it('output thresholds (advanced): optional fields, explained, used by the preview, inverted ones flagged on the field', () => {
    const onChange = vi.fn();
    const { rerender } = render(<CallConfigEditor value={simpleOn} onChange={onChange} />);
    openAdvanced();
    fireEvent.change(screen.getByLabelText('High from (output tokens requested)'), { target: { value: '16000' } });
    const next = onChange.mock.calls[0]![0];
    expect(next.thresholds).toEqual({ highFromOutputTokens: 16000 });
    rerender(<CallConfigEditor value={next} onChange={onChange} />);
    fireEvent.change(screen.getByLabelText('Output tokens requested by the example request'), { target: { value: '20000' } });
    expect(screen.getByTestId('call-config-preview-result')).toHaveTextContent('tier High');
    rerender(<CallConfigEditor value={{ ...simpleOn, thresholds: { mediumFromOutputTokens: 9000, highFromOutputTokens: 9000 } }} onChange={onChange} />);
    expect(screen.getByLabelText('High from (output tokens requested)')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent('medium threshold must be lower');
  });

  it('read-only disables the policy switches', () => {
    render(<CallConfigEditor value={simpleOn} onChange={vi.fn()} readOnly />);
    expect(screen.getByRole('switch', { name: /^AI assessment/ })).toBeDisabled();
  });
});

describe('CallConfigEditor — models unreadable (ROUT-898)', () => {
  it('shows the load error and keeps the current model, not "Not found"', async () => {
    vi.mocked(getModels).mockRejectedValueOnce(new Error('boom'));
    render(<CallConfigEditor value={llmCfg()} onChange={vi.fn()} />);
    expect((await screen.findAllByText(/could not load the models/i)).length).toBeGreaterThan(0);
    expect(screen.getByTitle('openai/gpt-5-nano')).toBeInTheDocument();
    expect(screen.queryByText('Not found')).toBeNull();
  });
});

describe('CallConfigEditor model selectors (ROUT-899)', () => {
  const models = [
    { id: 'ok', provider: 'openai' }, { id: 'off', provider: 'openai', enabled: false },
    { id: 'noconn', provider: 'openai', connectionEnabled: false }, { id: 'emb', provider: 'openai', capabilities: { embedding: true } },
  ];
  const show = (config: object) => render(<MemoryRouter><CallConfigEditor value={llmCfg(config)} onChange={vi.fn()} /></MemoryRouter>);

  it('lists non-routable chat models disabled with the reason, hides embedding ones; a disabled main model and reserve keep their value with a notice', async () => {
    vi.mocked(getModels).mockResolvedValueOnce(models as never);
    show({ model: 'off', fallbackModelIds: ['noconn'] });
    expect((await screen.findAllByTestId('blocked-model-notice')).length).toBeGreaterThan(0);
    openAdvanced();
    expect(screen.getAllByTestId('blocked-model-notice')).toHaveLength(2);
    fireEvent.click(within(screen.getByTestId('call-config-model-llm')).getByRole('combobox'));
    const rows = screen.getAllByRole('option');
    expect(rows.map(o => o.textContent?.split(/(?=Disabled|Connection disabled)/)[0])).toEqual(['okopenai', 'offopenai', 'noconnopenai']);
    expect(rows.map(o => o.getAttribute('aria-disabled'))).toEqual([null, 'true', 'true']);
  });

  it('without model:read no request is made and the saved id stays without judgment', () => {
    canReadModels = false;
    vi.mocked(getModels).mockClear();
    show({ model: 'off' });
    expect(getModels).not.toHaveBeenCalled();
    expect(within(screen.getByTestId('call-config-model-llm')).getByRole('combobox')).toHaveTextContent('off');
    expect(screen.queryByTestId('blocked-model-notice')).toBeNull();
    canReadModels = true;
  });
});

describe('CallSkippedText (ROUT-1127)', () => {
  it('words the reason of an effort skipped because of the tools', () => {
    render(<CallSkippedText skipped={[{ setting: 'effort', reason: 'tools_unsupported' }, { setting: 'maxOutputTokens', reason: 'client_kept' }]} />);
    expect(screen.getByText(/Effort: the model takes no effort with tools, Max output tokens: left as the client set it/)).toBeInTheDocument();
  });
});

describe('CallConfigEditor — decision policy data notice (ROUT-1016)', () => {
  const decisionCfg = (model: string) => ({ ...simpleOn, policies: [{ type: 'decision' as const, enabled: true, config: { model } }, { type: 'tokens' as const, enabled: true }] });
  it('a local chat model declared decision gets the via-chat notice only', async () => {
    render(<CallConfigEditor value={decisionCfg('local/decider')} onChange={vi.fn()} />);
    const box = screen.getByTestId('call-config-model-decision');
    await within(box).findByText(/answers through a chat provider/);
    expect(within(box).queryByText(/shared with a third party/)).toBeNull();
  });
  it('a TypeSafe model gets the third-party notice', async () => {
    render(<CallConfigEditor value={decisionCfg('typesafe/jev')} onChange={vi.fn()} />);
    const box = screen.getByTestId('call-config-model-decision');
    await within(box).findByText(/shared with a third party/);
    await new Promise(r => setTimeout(r, 20));
    expect(within(box).queryByText(/answers through a chat provider/)).toBeNull();
  });
  it('read-only shows no data notice', () => {
    render(<CallConfigEditor value={decisionCfg('local/decider')} onChange={vi.fn()} readOnly />);
    expect(within(screen.getByTestId('call-config-model-decision')).queryByRole('note')).toBeNull();
  });
});

describe('CallConfigEditor — fixed effort per task (ROUT-1252)', () => {
  const sw = () => screen.getByRole('switch', { name: /^Fixed effort per task/ });
  it('a configuration that did not exist is preselected on when the operator enables it', () => {
    const onChange = vi.fn();
    const { rerender } = render(<CallConfigEditor value={undefined} onChange={onChange} />);
    expect(screen.queryByTestId('call-config-fixed-effort')).toBeNull();
    fireEvent.click(screen.getByRole('switch', { name: /enable call configuration/i }));
    const next = onChange.mock.calls[0]![0];
    expect(next.fixedEffortPerTask).toBe(true);
    rerender(<CallConfigEditor value={next} onChange={onChange} />);
    expect(sw()).toBeChecked();
    // No column decides the effort yet: the switch stays visible and says so.
    expect(screen.getByTestId('call-config-fixed-effort-unused')).toHaveTextContent('No column decides the effort');
  });
  it('an existing configuration without the field stays off, also when re-enabled (no migration, L12)', () => {
    const onChange = vi.fn();
    const { rerender } = render(<CallConfigEditor value={simpleOn} onChange={onChange} />);
    expect(sw()).not.toBeChecked();
    expect(screen.queryByTestId('call-config-fixed-effort-unused')).toBeNull();
    rerender(<CallConfigEditor value={{ ...simpleOn, enabled: false }} onChange={onChange} />);
    fireEvent.click(screen.getByRole('switch', { name: /enable call configuration/i }));
    expect(onChange.mock.calls[0]![0].fixedEffortPerTask).toBeUndefined();
  });
  it('turning it on saves true, turning it off stores absence', () => {
    const onChange = vi.fn();
    const { rerender } = render(<CallConfigEditor value={simpleOn} onChange={onChange} />);
    fireEvent.click(sw());
    expect(onChange.mock.calls[0]![0].fixedEffortPerTask).toBe(true);
    rerender(<CallConfigEditor value={{ ...simpleOn, fixedEffortPerTask: true }} onChange={onChange} />);
    fireEvent.click(sw());
    expect('fixedEffortPerTask' in onChange.mock.calls[1]![0]).toBe(false);
  });
  it('effort imposed only through the client-values override counts as managed', () => {
    render(<CallConfigEditor value={{ enabled: true, tiers: {}, clientValues: { effort: 'override' }, fixedEffortPerTask: true }} onChange={vi.fn()} />);
    expect(screen.queryByTestId('call-config-fixed-effort-unused')).toBeNull();
  });
  it('says the effort is already kept on pinned rounds when keepModelInToolLoop is on', () => {
    const { unmount } = render(<CallConfigEditor value={simpleOn} onChange={vi.fn()} />);
    expect(screen.queryByTestId('call-config-fixed-effort-pinned')).toBeNull();
    unmount();
    render(<CallConfigEditor value={simpleOn} onChange={vi.fn()} keepModelInToolLoop />);
    expect(screen.getByTestId('call-config-fixed-effort-pinned')).toHaveTextContent('Same model during tool use is on');
  });
  it('read-only: visible, disabled, docs link still reachable', () => {
    render(<CallConfigEditor value={{ ...simpleOn, fixedEffortPerTask: true }} onChange={vi.fn()} readOnly />);
    expect(sw()).toBeChecked();
    expect(sw()).toBeDisabled();
    expect(within(screen.getByTestId('call-config-fixed-effort')).getByRole('link')).toHaveAttribute('href', expect.stringContaining('call-configuration#fixed-effort-per-task'));
  });
});
