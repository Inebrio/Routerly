import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { CallConfigEditor, callConfigError } from './CallConfigEditor';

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
    expect(screen.getByTestId('call-config-howtier')).toHaveTextContent('High from 16000');
    expect(screen.getByText(/Example: the client sends max tokens 1000/)).toBeInTheDocument();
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
    render(<MemoryRouter><CallConfigEditor value={on} onChange={vi.fn()} readOnly source="profile" profileHref="/dashboard/profiles/p1" /></MemoryRouter>);
    expect(screen.getByText('From profile')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Edit profile' })).toHaveAttribute('href', '/dashboard/profiles/p1');
    expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull();
  });

  it('warns about the hard cap', () => {
    render(<CallConfigEditor value={on} onChange={vi.fn()} />);
    expect(screen.getByRole('note')).toHaveTextContent(/hard cap/i);
  });
});
