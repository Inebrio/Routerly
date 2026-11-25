import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { RankingAlgorithmField, rankingDecisionDiffers } from './RankingAlgorithmField';

vi.mock('../api', () => ({
  getModels: vi.fn(async () => [
    { id: 'jev', name: 'Jev', provider: 'typesafe', capabilities: { decision: true } },
    { id: 'jev2', name: 'Jev 2', provider: 'typesafe', capabilities: { decision: true } },
    { id: 'gpt', name: 'GPT', provider: 'openai' },
  ]),
}));

describe('RankingAlgorithmField — decision model (ROUT-299)', () => {
  it('shows the decision model list only for the decision-model algorithm', () => {
    const { rerender } = render(<RankingAlgorithmField value="default" onChange={vi.fn()} />);
    expect(screen.queryByTestId('ranking-decision-models')).toBeNull();
    rerender(<RankingAlgorithmField value="decision-model" decision={{ model: 'jev' }} onChange={vi.fn()} onDecisionChange={vi.fn()} />);
    expect(screen.getByTestId('ranking-decision-models')).toBeInTheDocument();
  });

  it('adds a reserve from the decision models only', async () => {
    const onDecisionChange = vi.fn();
    render(<RankingAlgorithmField value="decision-model" decision={{ model: 'jev' }} onChange={vi.fn()} onDecisionChange={onDecisionChange} />);
    const add = await screen.findByRole('button', { name: /add fallback model/i });
    await waitFor(() => expect(add).not.toBeDisabled());
    fireEvent.click(add);
    expect(onDecisionChange).toHaveBeenCalledWith({ model: 'jev', fallbackModelIds: ['jev2'] });
  });

  it('read-only (inherited from a profile) lists the models without editing', () => {
    render(<RankingAlgorithmField value="decision-model" decision={{ model: 'jev', fallbackModelIds: ['jev2'] }} readOnly source="profile" />);
    expect(screen.getByTestId('ranking-decision-models')).toHaveTextContent('jev › jev2');
    expect(screen.queryByRole('button', { name: /add fallback model/i })).toBeNull();
  });

  it('edits the minimum confidence as a percentage, keeps the models, empty goes back to the default', () => {
    const onDecisionChange = vi.fn();
    render(<RankingAlgorithmField value="decision-model" decision={{ model: 'jev', fallbackModelIds: ['jev2'] }} onChange={vi.fn()} onDecisionChange={onDecisionChange} />);
    expect(screen.queryByLabelText('Minimum confidence')).toBeNull(); // advanced: closed by default
    fireEvent.click(screen.getByRole('button', { name: /advanced settings/i }));
    const input = screen.getByLabelText('Minimum confidence') as HTMLInputElement;
    expect(input.value).toBe('50');
    fireEvent.change(input, { target: { value: '40' } });
    expect(onDecisionChange).toHaveBeenLastCalledWith({ model: 'jev', fallbackModelIds: ['jev2'], minConfidence: 0.4 });
    fireEvent.change(input, { target: { value: '' } });
    expect(onDecisionChange).toHaveBeenLastCalledWith({ model: 'jev', fallbackModelIds: ['jev2'] });
  });

  it('changing the models keeps the minimum confidence', async () => {
    const onDecisionChange = vi.fn();
    render(<RankingAlgorithmField value="decision-model" decision={{ model: 'jev', minConfidence: 0.4 }} onChange={vi.fn()} onDecisionChange={onDecisionChange} />);
    const add = await screen.findByRole('button', { name: /add fallback model/i });
    await waitFor(() => expect(add).not.toBeDisabled());
    fireEvent.click(add);
    expect(onDecisionChange).toHaveBeenCalledWith({ model: 'jev', fallbackModelIds: ['jev2'], minConfidence: 0.4 });
  });

  it('read-only shows the minimum confidence', () => {
    render(<RankingAlgorithmField value="decision-model" decision={{ model: 'jev', minConfidence: 0.4 }} readOnly source="profile" />);
    expect(screen.getByTestId('ranking-min-confidence-value')).toHaveTextContent('40%');
  });

  it('rankingDecisionDiffers compares the settings', () => {
    expect(rankingDecisionDiffers({ model: 'a' }, { model: 'a' })).toBe(false);
    expect(rankingDecisionDiffers({ model: 'a' }, undefined)).toBe(true);
  });
});
