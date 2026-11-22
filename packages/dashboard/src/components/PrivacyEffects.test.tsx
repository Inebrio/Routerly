import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import '../i18n';

const diag = (active: boolean, eligible: boolean) => ({
  requirements: { active, effective: { noTraining: true }, router: null },
  destinations: [{ modelId: 'm1', role: 'candidate', eligible, reasons: eligible ? [] : ['training_unknown'], claims: {} }],
});
vi.mock('../api', () => ({
  getRouters: vi.fn(async () => [{ id: 'r1', name: 'Strict' }, { id: 'r2', name: 'Open' }]),
  getRouterPrivacy: vi.fn(async (id: string) => (id === 'r1' ? diag(true, false) : diag(false, true))),
}));
import { PrivacyEffects } from './PrivacyEffects';

describe('PrivacyEffects', () => {
  it('lists routers with requirements and how they judge the model, with a link to the Routing tab', async () => {
    render(<MemoryRouter><PrivacyEffects modelIds={['m1']} /></MemoryRouter>);
    expect(await screen.findByText('Strict')).toBeInTheDocument();
    expect(screen.queryByText('Open')).not.toBeInTheDocument();
    expect(screen.getByText('is excluded')).toBeInTheDocument();
    expect(screen.getByText('Training unknown')).toBeInTheDocument();
    expect(screen.getByRole('link')).toHaveAttribute('href', '/dashboard/routers/r1/routing');
  });
  it('says so when the model is not used by a router with requirements', async () => {
    render(<MemoryRouter><PrivacyEffects modelIds={['other']} /></MemoryRouter>);
    expect(await screen.findByText(/Not used by any router/)).toBeInTheDocument();
  });
});
