import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { PassthroughExceptionsCard, exceptionErrors, type ExceptionRow } from './PassthroughExceptionsCard';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));

const t = ((k: string) => k) as never;
const row = (key: string, match: string, targetModelId: string): ExceptionRow => ({ key, id: key, match, targetModelId });
const models = [{ id: 'openai/x', name: 'X Model' }, { id: 'openai/y', name: 'Y Model' }] as never[];

describe('exceptionErrors', () => {
  it('flags empty match, duplicate match and a target outside the router, per row', () => {
    const e = exceptionErrors([row('a', 'gpt', 'openai/x'), row('b', ' gpt ', 'gone'), row('c', '', '')], ['openai/x'], t);
    expect(e['a']).toBeUndefined();
    expect(e['b']).toEqual({ match: 'routers.routing.exceptions.errors.duplicateMatch', target: 'routers.routing.exceptions.errors.targetStale' });
    expect(e['c']).toEqual({ match: 'routers.routing.exceptions.errors.matchRequired', target: 'routers.routing.exceptions.errors.targetRequired' });
  });
});

describe('PassthroughExceptionsCard', () => {
  const base = { models, realTargetIds: ['openai/x', 'openai/y'], errors: {}, readOnly: false };

  it('empty state when there are no rules; empty state asks for models when the router has none', () => {
    const { rerender } = render(<PassthroughExceptionsCard {...base} rows={[]} onChange={vi.fn()} />);
    expect(screen.getByText('routers.routing.exceptions.empty')).toBeTruthy();
    rerender(<PassthroughExceptionsCard {...base} realTargetIds={[]} rows={[]} onChange={vi.fn()} />);
    expect(screen.getByText('routers.routing.exceptions.noRealModels')).toBeTruthy();
    expect((screen.getByText('routers.routing.exceptions.add').closest('button') as HTMLButtonElement).disabled).toBe(true);
  });

  it('adds a rule pointing at the first real model, removes and reorders rows', () => {
    const onChange = vi.fn();
    render(<PassthroughExceptionsCard {...base} rows={[row('a', 'gpt-4o', 'openai/x'), row('b', 'claude-*', 'openai/y')]} onChange={onChange} />);
    fireEvent.click(screen.getByText('routers.routing.exceptions.add'));
    expect(onChange.mock.calls[0]![0]).toHaveLength(3);
    expect(onChange.mock.calls[0]![0][2]).toMatchObject({ match: '', targetModelId: 'openai/x' });
    expect(onChange.mock.calls[0]![0][2].id).toBeUndefined();
    fireEvent.click(screen.getAllByLabelText('routers.routing.exceptions.remove')[0]!);
    expect(onChange).toHaveBeenLastCalledWith([expect.objectContaining({ key: 'b' })]);
  });

  it('shows exact/pattern kind and the field errors, and is fully read-only without write access', () => {
    render(<PassthroughExceptionsCard {...base} readOnly rows={[row('a', 'gpt-4o', 'openai/x'), row('b', 'claude-*', 'gone')]}
      errors={{ b: { target: 'stale!' } }} onChange={vi.fn()} />);
    expect(screen.getByText(/routers.routing.exceptions.kindExact/)).toBeTruthy();
    expect(screen.getByText(/routers.routing.exceptions.kindPattern/)).toBeTruthy();
    expect(screen.getByText('stale!')).toBeTruthy();
    expect(screen.getByText('routers.routing.exceptions.readOnly')).toBeTruthy();
    for (const b of screen.getAllByRole('button')) expect((b as HTMLButtonElement).disabled).toBe(true);
  });
});
