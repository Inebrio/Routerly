import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { CallConfigEditor, callConfigError } from './CallConfigEditor';

vi.mock('../api', () => ({
  getModels: () => Promise.resolve([
    { id: 'openai/gpt-5-nano', provider: 'openai', enabled: true },
    { id: 'local/decider', provider: 'local', enabled: true, capabilities: { decision: true } },
  ]),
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

describe('CallConfigEditor — comprehension (ROUT-841)', () => {
  it('explains tiers with the effective thresholds and gives a client-value example', () => {
    render(<CallConfigEditor value={{ ...on, thresholds: { mediumFromTokens: 3000 } }} onChange={vi.fn()} />);
    expect(screen.getByTestId('call-config-howtier')).toHaveTextContent('Low below 3000, Medium from 3000');
    expect(screen.queryByTestId('call-config-howtier-output')).toBeNull();
    expect(screen.getByText(/Example: the client sends max tokens 1000/)).toBeInTheDocument();
  });
  it('cites the output thresholds only when they are set', () => {
    render(<CallConfigEditor value={{ ...on, thresholds: { highFromOutputTokens: 16000 } }} onChange={vi.fn()} />);
    expect(screen.getByTestId('call-config-howtier-output')).toHaveTextContent('High ≥ 16000 output tokens');
  });
  it('preview follows tools: a small request with tools is Medium', () => {
    render(<CallConfigEditor value={{ enabled: true, tiers: { medium: { effort: 'medium' } } }} onChange={vi.fn()} />);
    expect(screen.getByTestId('call-config-preview-result')).toHaveTextContent('Tier Low');
    fireEvent.click(screen.getByRole('switch', { name: /with tools/i }));
    expect(screen.getByTestId('call-config-preview-result')).toHaveTextContent('Tier Medium');
    expect(screen.getByTestId('call-config-preview-result')).toHaveTextContent('Effort medium');
  });
  it('no warning when off, warning when inverted', () => {
    const bad = { enabled: true, tiers: { low: { maxOutputTokens: 4000 }, high: { maxOutputTokens: 500 } } };
    const { rerender } = render(<CallConfigEditor value={bad} onChange={vi.fn()} />);
    expect(screen.getByTestId('call-config-incoherent')).toHaveTextContent(/Max output tokens: Low is set higher than High/);
    rerender(<CallConfigEditor value={{ ...bad, enabled: false }} onChange={vi.fn()} />);
    expect(screen.queryByTestId('call-config-incoherent')).not.toBeInTheDocument();
  });
});

describe('CallConfigEditor', () => {
  it('shows the disabled empty state when untouched and emits enabled:true on toggle', () => {
    const onChange = vi.fn();
    render(<CallConfigEditor value={undefined} onChange={onChange} />);
    expect(screen.getByTestId('call-config-editor')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('switch', { name: /enable call configuration/i }));
    expect(onChange).toHaveBeenCalledWith({ enabled: true, tiers: {} });
  });

  it('disabling keeps the tier data', () => {
    const onChange = vi.fn();
    render(<CallConfigEditor value={on} onChange={onChange} />);
    fireEvent.click(screen.getByRole('switch', { name: /enable call configuration/i }));
    expect(onChange).toHaveBeenCalledWith({ ...on, enabled: false });
  });

  it('edits max output tokens and shows the validation error', () => {
    const onChange = vi.fn();
    const { rerender } = render(<CallConfigEditor value={on} onChange={onChange} />);
    const inputs = screen.getAllByRole('spinbutton') as HTMLElement[];
    fireEvent.change(inputs[0]!, { target: { value: '4096' } });
    expect(onChange).toHaveBeenCalledWith({ enabled: true, tiers: { low: { effort: 'low', maxOutputTokens: 4096 } } });
    rerender(<CallConfigEditor value={{ enabled: true, tiers: { low: { maxOutputTokens: 3 } } }} onChange={onChange} />);
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });

  it('read-only disables every control and never emits', () => {
    const onChange = vi.fn();
    render(<CallConfigEditor value={on} onChange={onChange} readOnly source="profile" />);
    expect(screen.getByRole('switch', { name: /enable call configuration/i })).toBeDisabled();
    screen.getAllByRole('spinbutton').filter(i => !/example request/.test(i.getAttribute('aria-label') ?? '')).forEach(i => expect(i).toBeDisabled());
    screen.getAllByRole('combobox').forEach(c => expect(c).toHaveAttribute('aria-disabled', 'true'));
    fireEvent.click(screen.getAllByRole('combobox')[0]!);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('client policy is one toggle per setting; off is stored as absence', () => {
    const onChange = vi.fn();
    const { rerender } = render(<CallConfigEditor value={on} onChange={onChange} />);
    fireEvent.click(screen.getByRole('switch', { name: 'Effort' }));
    expect(onChange).toHaveBeenLastCalledWith({ ...on, clientValues: { effort: 'override' } });
    rerender(<CallConfigEditor value={{ ...on, clientValues: { effort: 'override' } }} onChange={onChange} />);
    expect(screen.getByRole('switch', { name: 'Effort' })).toBeChecked();
    fireEvent.click(screen.getByRole('switch', { name: 'Effort' }));
    expect(onChange).toHaveBeenLastCalledWith({ ...on, clientValues: {} });
  });

  it('a set level can be cleared without a fake "unset" option', () => {
    const onChange = vi.fn();
    render(<CallConfigEditor value={on} onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(onChange).toHaveBeenCalledWith({ enabled: true, tiers: { low: {} } });
  });

  it('inherited from a profile: badge, link to the profile, no clear button', () => {
    render(<MemoryRouter><CallConfigEditor value={on} onChange={vi.fn()} readOnly source="profile" profileHref="/dashboard/routers/profiles/p1" /></MemoryRouter>);
    expect(screen.getByText('From profile')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Edit profile' })).toHaveAttribute('href', '/dashboard/routers/profiles/p1');
    expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull();
  });

  it('warns about the hard cap', () => {
    render(<CallConfigEditor value={on} onChange={vi.fn()} />);
    expect(screen.getByRole('note')).toHaveTextContent(/hard cap/i);
  });
});

describe('CallConfigEditor — policies (ROUT-841)', () => {
  it('lists the three policies, mechanical first and the others off, with the default stored as absence', () => {
    render(<CallConfigEditor value={on} onChange={vi.fn()} />);
    const ids = screen.getAllByTestId(/^call-config-policy-/).map(e => e.getAttribute('data-testid'));
    expect(ids).toEqual(['call-config-policy-tokens', 'call-config-policy-llm', 'call-config-policy-decision']);
    expect(screen.getByRole('switch', { name: 'Input tokens' })).toBeChecked();
    expect(screen.getByRole('switch', { name: 'Small chat model' })).not.toBeChecked();
  });

  it('enabling a policy emits the whole ordered list', () => {
    const onChange = vi.fn();
    render(<CallConfigEditor value={on} onChange={onChange} />);
    fireEvent.click(screen.getByRole('switch', { name: 'Small chat model' }));
    expect(onChange.mock.calls[0]![0].policies).toEqual([
      { type: 'tokens', enabled: true }, { type: 'llm', enabled: true }, { type: 'decision', enabled: false },
    ]);
  });

  it('moving a policy up changes the order (and so the weight)', () => {
    const onChange = vi.fn();
    render(<CallConfigEditor value={on} onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'Move Small chat model up' }));
    expect(onChange.mock.calls[0]![0].policies.map((p: { type: string }) => p.type)).toEqual(['llm', 'tokens', 'decision']);
  });

  it('a model-based policy asks for a model and blocks saving until chosen', async () => {
    const cfg = { ...on, policies: [{ type: 'llm' as const, enabled: true }, { type: 'tokens' as const, enabled: true }] };
    render(<CallConfigEditor value={cfg} onChange={vi.fn()} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose a model');
    expect(callConfigError(cfg)).toBe('policy_model_required');
  });

  it('says the preview is mechanical only when a model-based policy is on', () => {
    const cfg = { ...on, policies: [{ type: 'llm' as const, enabled: true, config: { model: 'openai/gpt-5-nano' } }, { type: 'tokens' as const, enabled: true }] };
    render(<CallConfigEditor value={cfg} onChange={vi.fn()} />);
    expect(screen.getByTestId('call-config-preview-mechanical')).toBeInTheDocument();
  });

  it('advanced mode: toggle per model policy, stored as config.mode, help text with the cap range (ROUT-841 v3)', () => {
    const onChange = vi.fn();
    const cfg = { enabled: true, tiers: { low: { maxOutputTokens: 512 }, high: { maxOutputTokens: 4000 } }, policies: [{ type: 'llm' as const, enabled: true, config: { model: 'openai/gpt-5-nano' } }, { type: 'tokens' as const, enabled: true }] };
    const { rerender } = render(<CallConfigEditor value={cfg} onChange={onChange} />);
    const toggle = within(screen.getByTestId('call-config-policy-mode-llm')).getByRole('switch');
    expect(toggle).not.toBeChecked();
    expect(screen.getByTestId('call-config-policy-mode-llm')).toHaveTextContent('values are those of the tier columns');
    fireEvent.click(toggle);
    const next = onChange.mock.calls[0]![0];
    expect(next.policies[0]).toEqual({ type: 'llm', enabled: true, config: { model: 'openai/gpt-5-nano', mode: 'values' } });
    rerender(<CallConfigEditor value={next} onChange={onChange} />);
    expect(screen.getByTestId('call-config-policy-mode-llm')).toHaveTextContent('Max output tokens between 512 and 4000');
    fireEvent.click(within(screen.getByTestId('call-config-policy-mode-llm')).getByRole('switch'));
    expect(onChange.mock.calls[1]![0].policies[0]).toEqual({ type: 'llm', enabled: true, config: { model: 'openai/gpt-5-nano' } }); // tier = absence
  });

  it('advanced mode warns when there is nothing to propose or a single cap', () => {
    const pol = [{ type: 'llm' as const, enabled: true, config: { model: 'openai/gpt-5-nano', mode: 'values' as const } }];
    const { unmount } = render(<CallConfigEditor value={{ enabled: true, tiers: {}, policies: pol }} onChange={vi.fn()} />);
    expect(screen.getByText(/Small chat model is in advanced mode, but no tier column has a value/)).toBeInTheDocument();
    unmount();
    render(<CallConfigEditor value={{ enabled: true, tiers: { low: { maxOutputTokens: 900 } }, policies: pol }} onChange={vi.fn()} />);
    expect(screen.getByText(/only one tier sets max output tokens \(900\)/)).toBeInTheDocument();
  });

  it('read-only shows the advanced-mode toggle disabled', () => {
    const pol = [{ type: 'decision' as const, enabled: true, config: { model: 'local/decider', mode: 'values' as const } }];
    render(<CallConfigEditor value={{ enabled: true, tiers: { low: { effort: 'low' } }, policies: pol }} onChange={vi.fn()} readOnly />);
    const toggle = within(screen.getByTestId('call-config-policy-mode-decision')).getByRole('switch');
    expect(toggle).toBeChecked();
    expect(toggle).toBeDisabled();
  });

  it('output thresholds: optional fields, explained, used by the preview, inverted ones flagged on the field', () => {
    const onChange = vi.fn();
    const { rerender } = render(<CallConfigEditor value={on} onChange={onChange} />);
    expect(screen.queryByTestId('call-config-howtier-output')).toBeNull();
    fireEvent.change(screen.getByLabelText('High from (output tokens requested)'), { target: { value: '16000' } });
    const next = onChange.mock.calls[0]![0];
    expect(next.thresholds).toEqual({ highFromOutputTokens: 16000 });
    rerender(<CallConfigEditor value={{ ...next, tiers: { high: { effort: 'high' } } }} onChange={onChange} />);
    expect(screen.getByTestId('call-config-howtier-output')).toHaveTextContent('High ≥ 16000 output tokens');
    fireEvent.change(screen.getByLabelText('Output tokens requested by the example request'), { target: { value: '20000' } });
    expect(screen.getByTestId('call-config-preview-result')).toHaveTextContent('Tier High');
    rerender(<CallConfigEditor value={{ ...on, thresholds: { mediumFromOutputTokens: 9000, highFromOutputTokens: 9000 } }} onChange={onChange} />);
    expect(screen.getByLabelText('High from (output tokens requested)')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent('medium threshold must be lower');
  });

  it('read-only disables the policy switches and hides the order buttons', () => {
    render(<CallConfigEditor value={on} onChange={vi.fn()} readOnly />);
    expect(screen.getByRole('switch', { name: 'Small chat model' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /Move/ })).toBeNull();
  });
});
