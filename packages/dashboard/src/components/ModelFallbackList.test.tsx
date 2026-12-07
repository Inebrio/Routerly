import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { ModelFallbackList } from './ModelFallbackList';

const options = ['a', 'b', 'c'].map(v => ({ value: v, label: v }));
const setup = (ids: string[], extra: object = {}) => {
  const onChange = vi.fn();
  render(<ModelFallbackList ids={ids} onChange={onChange} options={options} ariaLabel="Models" {...extra} />);
  return onChange;
};

describe('ModelFallbackList', () => {
  it('the first is the main model (translated label), the others are reserves', () => {
    setup(['a', 'b']);
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(screen.getAllByText('main')).toHaveLength(1);
    expect(screen.getByText(/first model is the main one/i)).toBeInTheDocument();
  });
  it('rows are compact and every row has the badge slot, so the selectors line up', () => {
    const { container } = render(<ModelFallbackList ids={['a', 'b']} onChange={vi.fn()} options={options} ariaLabel="Models" />);
    expect(container.querySelector('.sortable-list.compact')).not.toBeNull();
    expect(container.querySelectorAll('.model-fallback-badge')).toHaveLength(2);
  });
  it('a long model name shrinks the selector (minWidth 0) and shows in full on hover', () => {
    const long = 'typesafe/TypeSafe AI – modelli decisionali/jev-latest';
    const { container } = render(<ModelFallbackList ids={[long]} onChange={vi.fn()} options={[{ value: long, label: long }]} ariaLabel="Models" />);
    expect((container.querySelector('[role="combobox"]')!.parentElement!.parentElement as HTMLElement).style.minWidth).toBe('0');
    expect(screen.getByTitle(long)).toBeInTheDocument();
  });
  it('on a narrow container the selector gets a line of its own (container query in index.css)', () => {
    const { container } = render(<ModelFallbackList ids={['a']} onChange={vi.fn()} options={options} ariaLabel="Models" />);
    expect(container.querySelector('.model-fallback .sortable-body > .model-fallback-row')).not.toBeNull();
    const css = readFileSync(resolve(__dirname, '../index.css'), 'utf8');
    const narrow = css.slice(css.indexOf('@container (max-width: 440px)'));
    expect(narrow).toMatch(/\.model-fallback \.sortable-body \{[^}]*flex-basis: 100%/);
    expect(narrow).toMatch(/\.model-fallback-row \{[^}]*flex-direction: column/);
  });
  it('labels every row: main, then reserve 1, reserve 2; the add button is the shared dashed one', () => {
    setup(['a', 'b', 'c']);
    expect(screen.getByText('main')).toBeInTheDocument();
    expect(screen.getByText('reserve 1')).toBeInTheDocument();
    expect(screen.getByText('reserve 2')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /add fallback model/i })).toHaveClass('add-dashed');
  });
  it('reserves only (main chosen elsewhere): no main label, no hint, reserves numbered from 1', () => {
    setup(['b', 'c'], { reservesOnly: true });
    expect(screen.queryByText('main')).toBeNull();
    expect(screen.queryByText(/first model is the main one/i)).toBeNull();
    expect(screen.getByText('reserve 1')).toBeInTheDocument();
    expect(screen.getByText('reserve 2')).toBeInTheDocument();
  });
  it('adds the first model not yet used', () => {
    const onChange = setup(['a']);
    fireEvent.click(screen.getByRole('button', { name: /add fallback model/i }));
    expect(onChange).toHaveBeenCalledWith(['a', 'b']);
  });
  it('no free model: add is disabled', () => {
    setup(['a', 'b', 'c']);
    expect(screen.getByRole('button', { name: /add fallback model/i })).toBeDisabled();
  });
  it('removes a row, but never the last one when keepOne', () => {
    const onChange = setup(['a', 'b']);
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove model' })[1]!);
    expect(onChange).toHaveBeenCalledWith(['a']);
  });
  it('keeps the last row', () => {
    setup(['a']);
    expect(screen.getByRole('button', { name: 'Remove model' })).toBeDisabled();
  });
  it('reorders from the keyboard buttons', () => {
    const onChange = setup(['a', 'b', 'c']);
    fireEvent.click(within(screen.getAllByRole('listitem')[2]!).getByRole('button', { name: 'Move item 3 up' }));
    expect(onChange).toHaveBeenCalledWith(['a', 'c', 'b']);
  });
  it('read-only: nothing is editable', () => {
    setup(['a', 'b'], { disabled: true });
    expect(screen.getByRole('button', { name: /add fallback model/i })).toBeDisabled();
    screen.getAllByRole('button', { name: 'Remove model' }).forEach(b => expect(b).toBeDisabled());
  });
});

describe('ModelFallbackList with blocked models and load states (ROUT-898)', () => {
  const opts = [{ value: 'a', label: 'a' }, { value: 'off', label: 'off', blocked: 'disabled' as const }];
  it('keeps the blocked row, warns, can reorder and remove it, and never adds a blocked model', () => {
    const onChange = vi.fn();
    render(<ModelFallbackList ids={['off', 'a']} onChange={onChange} options={opts} ariaLabel="Models" />);
    expect(screen.getAllByTestId('blocked-model-notice')).toHaveLength(1);
    expect(screen.getByRole('button', { name: /add fallback model/i })).toBeDisabled();
    fireEvent.click(screen.getAllByRole('button', { name: /remove model/i })[0]!);
    expect(onChange).toHaveBeenCalledWith(['a']);
    fireEvent.click(screen.getByRole('button', { name: /move item 1 down/i }));
    expect(onChange).toHaveBeenCalledWith(['a', 'off']);
  });
  it('loaded with nothing selectable says so', () => {
    render(<ModelFallbackList ids={[]} onChange={vi.fn()} options={[]} ariaLabel="Models" modelsState="loaded" />);
    expect(screen.getByText(/no model can be selected/i)).toBeInTheDocument();
  });
  it('load error: its own message, add disabled', () => {
    render(<ModelFallbackList ids={['a']} onChange={vi.fn()} options={options} ariaLabel="Models" modelsState="error" />);
    expect(screen.getByText(/could not load the models/i)).toBeInTheDocument();
    expect(screen.queryByText(/no model can be selected/i)).toBeNull();
    expect(screen.getByRole('button', { name: /add fallback model/i })).toBeDisabled();
  });
  it('loading: no message, add disabled', () => {
    render(<ModelFallbackList ids={[]} onChange={vi.fn()} options={[]} ariaLabel="Models" modelsState="loading" />);
    expect(screen.queryByTestId('model-list-notice')).toBeNull();
    expect(screen.getByRole('button', { name: /add fallback model/i })).toBeDisabled();
  });
  it('a blocked model is listed in a row disabled with the reason, never chosen nor added (ROUT-1035)', () => {
    const onChange = vi.fn();
    const opts = [{ value: 'a', label: 'a' }, { value: 'off', label: 'off', blocked: 'disabled' as const }];
    render(<ModelFallbackList ids={['a']} onChange={onChange} options={opts} ariaLabel="Models" />);
    expect(screen.getByRole('button', { name: /add fallback model/i })).toBeDisabled();
    fireEvent.click(screen.getByRole('combobox'));
    const off = screen.getAllByRole('option').find(o => o.textContent?.startsWith('off'))!;
    expect(off).toHaveAttribute('aria-disabled', 'true');
    expect(within(off).getByTestId('blocked-model-notice')).toBeInTheDocument();
    fireEvent.click(off);
    expect(onChange).not.toHaveBeenCalled();
  });
  it('ids chosen elsewhere (taken) are not offered and do not count as an empty list', () => {
    render(<ModelFallbackList ids={[]} onChange={vi.fn()} options={[{ value: 'a', label: 'a' }]} taken={['a']} ariaLabel="Models" />);
    expect(screen.getByRole('button', { name: /add fallback model/i })).toBeDisabled();
    expect(screen.queryByTestId('model-list-notice')).toBeNull();
  });
});
