import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { RankingAlgorithmField, rankingDecisionDiffers } from './RankingAlgorithmField';
import { getModels } from '../api';

vi.mock('../AuthContext', () => ({ useAuth: () => ({ can: () => true }) }));
vi.mock('../api', () => ({
  getModels: vi.fn(async () => [
    { id: 'jev', name: 'Jev', provider: 'typesafe', capabilities: { decision: true } },
    { id: 'jev2', name: 'Jev 2', provider: 'typesafe', capabilities: { decision: true } },
    { id: 'gpt', name: 'GPT', provider: 'openai' },
    { id: 'ollama/qwen', name: 'Qwen', provider: 'ollama', capabilities: { decision: true } },
  ]),
  getProviderDescriptors: vi.fn(async () => [
    { id: 'typesafe', label: 'TypeSafe', nativeCapabilities: { decision: true } },
    { id: 'ollama', label: 'Ollama', nativeCapabilities: {} },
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

describe('RankingAlgorithmField — non routable decision models (ROUT-898)', () => {
  const m = (id: string, extra: object = {}) => ({ id, provider: 'typesafe', capabilities: { decision: true }, ...extra });
  it('preselects the first routable decision model', async () => {
    vi.mocked(getModels).mockResolvedValueOnce([m('off', { enabled: false }), m('jev')] as never);
    const onDecisionChange = vi.fn();
    render(<RankingAlgorithmField value="decision-model" decision={undefined} onChange={vi.fn()} onDecisionChange={onDecisionChange} />);
    await waitFor(() => expect(screen.getByRole('button', { name: /add fallback model/i })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('combobox', { name: 'Ranking algorithm' }));
    fireEvent.click(screen.getByRole('option', { name: /decision model/i }));
    expect(onDecisionChange).toHaveBeenCalledWith({ model: 'jev' });
  });
  it('read-only warns on a disabled model', async () => {
    vi.mocked(getModels).mockResolvedValueOnce([m('off', { enabled: false })] as never);
    render(<MemoryRouter><RankingAlgorithmField value="decision-model" decision={{ model: 'off' }} readOnly source="profile" /></MemoryRouter>);
    expect(await screen.findByTestId('blocked-model-notice')).toHaveTextContent('Disabled');
  });
  it('load error: message, value stays, not judged as not found', async () => {
    vi.mocked(getModels).mockRejectedValueOnce(new Error('boom'));
    render(<RankingAlgorithmField value="decision-model" decision={{ model: 'jev' }} onChange={vi.fn()} onDecisionChange={vi.fn()} />);
    expect(await screen.findByText(/could not load the models/i)).toBeInTheDocument();
    expect(screen.getByTitle('jev')).toBeInTheDocument();
    expect(screen.queryByText('Not found')).toBeNull();
  });
});

describe('RankingAlgorithmField — data notice follows the chosen model (ROUT-1016)', () => {
  const thirdParty = /shared with a third party/;
  const viaChat = /answers through a chat provider/;
  it('a local Ollama decision model gets the via-chat notice, not the third-party one', async () => {
    render(<RankingAlgorithmField value="decision-model" decision={{ model: 'ollama/qwen' }} onChange={vi.fn()} onDecisionChange={vi.fn()} />);
    await waitFor(() => expect(screen.getByText(viaChat)).toBeInTheDocument());
    expect(screen.queryByText(thirdParty)).toBeNull();
  });
  it('a TypeSafe decision model keeps the third-party notice', async () => {
    render(<RankingAlgorithmField value="decision-model" decision={{ model: 'jev' }} onChange={vi.fn()} onDecisionChange={vi.fn()} />);
    await screen.findByText(thirdParty);
    await new Promise(r => setTimeout(r, 20));
    expect(screen.queryByText(viaChat)).toBeNull();
  });
  it('a mixed list shows both notices', async () => {
    render(<RankingAlgorithmField value="decision-model" decision={{ model: 'jev', fallbackModelIds: ['ollama/qwen'] }} onChange={vi.fn()} onDecisionChange={vi.fn()} />);
    await waitFor(() => expect(screen.getByText(viaChat)).toBeInTheDocument());
    expect(screen.getByText(thirdParty)).toBeInTheDocument();
  });
  it('read-only shows no data notice (unchanged)', async () => {
    render(<RankingAlgorithmField value="decision-model" decision={{ model: 'ollama/qwen' }} readOnly source="profile" />);
    await new Promise(r => setTimeout(r, 20));
    expect(screen.queryByRole('note')).toBeNull();
  });
});
