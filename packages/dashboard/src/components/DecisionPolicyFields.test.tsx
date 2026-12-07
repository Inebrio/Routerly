import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { DecisionPolicyFields } from './DecisionPolicyFields';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));
vi.mock('../AuthContext', () => ({ useAuth: () => ({ can: () => true }) }));

describe('DecisionPolicyFields — blocked decision models (ROUT-1035)', () => {
  const base = { config: { mode: 'models' as const }, onChange: vi.fn(), modelsState: 'loaded' as const, idx: 0 };

  it('the only decision model disabled: the select lists it blocked with the reason and the notice says nothing is selectable', () => {
    render(<MemoryRouter><DecisionPolicyFields {...base} models={[{ id: 'p/ask', provider: 'p', capabilities: { decision: true }, enabled: false }] as never[]} /></MemoryRouter>);
    // Nothing selectable: the shared notice explains it (twin: ModelFallbackList).
    expect(screen.getByTestId('model-list-notice')).toBeTruthy();
    fireEvent.click(screen.getByRole('combobox'));
    const rows = screen.getAllByRole('option');
    expect(rows).toHaveLength(1);
    // The blocked model stays visible, not selectable, with its reason.
    expect(rows[0]).toHaveAttribute('aria-disabled', 'true');
    expect(rows[0]!.textContent).toContain('common.blockedModel.hint.disabled');
  });
});