import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../../api', () => ({ createExperimentToken: vi.fn(), getUsers: vi.fn().mockResolvedValue([]) }));
vi.mock('../../utils/clipboard', () => ({ writeToClipboard: vi.fn() }));
vi.mock('../../AuthContext', () => ({ useAuth: vi.fn() }));
vi.mock('./ExperimentLayout', () => ({ useExperiment: vi.fn() }));
const navigate = vi.fn();
vi.mock('react-router-dom', async (orig) => ({ ...(await orig<typeof import('react-router-dom')>()), useNavigate: () => navigate }));

import { ExperimentTokenCreatePage } from './ExperimentTokenCreatePage';
import { createExperimentToken } from '../../api';
import { writeToClipboard } from '../../utils/clipboard';
import { useAuth } from '../../AuthContext';
import { useExperiment } from './ExperimentLayout';

const mockCreate = vi.mocked(createExperimentToken as (...a: unknown[]) => Promise<unknown>);
const mockCopy = vi.mocked(writeToClipboard);
const VALID = 'sk-rt-7f3a9c1e5b2d8f40a6e3c9b17d5f2a8e4c0b6d9f1a3e7c5b';
const experiment = { id: 'exp-1', name: 'Cheap vs premium', variants: [], tokens: [{ id: 't1', tokenSnippet: 'sk-rt-abc', createdAt: '2026-07-01T00:00:00.000Z' }], createdAt: '2026-07-01T00:00:00.000Z' };
const setExperiment = vi.fn();

function setAuth(perms: string[]) {
  vi.mocked(useAuth).mockReturnValue({ can: vi.fn((p: string) => perms.includes(p)) } as unknown as ReturnType<typeof useAuth>);
}
function setContext(value: unknown) {
  vi.mocked(useExperiment).mockReturnValue({ experiment: value, setExperiment } as unknown as ReturnType<typeof useExperiment>);
}
const createBtn = () => screen.getByRole('button', { name: 'Create token' });

beforeEach(() => {
  mockCreate.mockResolvedValue({ token: 'sk-rt-plaintext', tokenInfo: { id: 't2', tokenSnippet: 'sk-rt-xyz', createdAt: '2026-08-01T00:00:00.000Z' } });
  mockCopy.mockResolvedValue(undefined);
  setAuth(['experiments:read', 'experiments:manage']);
  setContext(experiment);
});
afterEach(() => vi.clearAllMocks());

describe('ExperimentTokenCreatePage', () => {
  it('renders nothing until the layout has the experiment', () => {
    setContext(null);
    const { container } = render(<ExperimentTokenCreatePage />);
    expect(container).toBeEmptyDOMElement();
  });

  it('Generate (default) creates as today, reveals once and appends to the list', async () => {
    render(<ExperimentTokenCreatePage />);
    expect(screen.getByRole('radio', { name: 'Generate automatically' })).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(createBtn());
    await waitFor(() => expect(mockCreate).toHaveBeenCalledWith('exp-1', undefined, undefined));
    expect(await screen.findByText('sk-rt-plaintext')).toBeInTheDocument();
    expect(screen.getByText('sk-rt-plaintext')).toHaveAttribute('dir', 'ltr'); // RTL dashboards too (ROUT-1026)
    const update = setExperiment.mock.calls[0]![0] as (p: unknown) => { tokens: { id: string }[] };
    expect(update(experiment).tokens.map(t => t.id)).toEqual(['t1', 't2']);
  });

  it('copies the revealed token; Done goes back to the Token tab', async () => {
    render(<ExperimentTokenCreatePage />);
    await userEvent.click(createBtn());
    await userEvent.click(await screen.findByRole('button', { name: /copy/i }));
    await waitFor(() => expect(mockCopy).toHaveBeenCalledWith('sk-rt-plaintext'));
    expect(await screen.findByText('Copied!')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(navigate).toHaveBeenCalledWith('/dashboard/routers/experiments/exp-1/token');
  });

  it('tells the user to copy by hand when the clipboard refuses', async () => {
    mockCopy.mockRejectedValue(new Error('denied'));
    render(<ExperimentTokenCreatePage />);
    await userEvent.click(createBtn());
    await userEvent.click(await screen.findByRole('button', { name: /copy/i }));
    expect(await screen.findByText(/Copy failed/)).toBeInTheDocument();
  });

  it('manual: invalid value blocks Create with the rule message; valid value is sent trimmed', async () => {
    mockCreate.mockResolvedValueOnce({ token: VALID, tokenInfo: { id: 't3', tokenSnippet: 'sk-rt-7f3', createdAt: '2026-08-01T00:00:00.000Z' } });
    render(<ExperimentTokenCreatePage />);
    await userEvent.click(screen.getByRole('radio', { name: 'Enter a value' }));
    expect(createBtn()).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Value'), { target: { value: 'sk-rt-mcp-' + 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6' } });
    expect(screen.getByRole('alert').textContent).toMatch(/reserved for other credentials/);
    expect(createBtn()).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Value'), { target: { value: `${VALID}  ` } });
    expect(screen.queryByRole('alert')).toBeNull();
    await userEvent.click(createBtn());
    await waitFor(() => expect(mockCreate).toHaveBeenCalledWith('exp-1', VALID, undefined));
    expect(await screen.findByText(VALID)).toBeInTheDocument();
  });

  it('409 token_taken: translated message under the field, value kept', async () => {
    mockCreate.mockRejectedValueOnce(Object.assign(new Error('This token value is already in use. Choose another one.'), { status: 409, code: 'token_taken', fields: [{ path: 'token' }] }));
    render(<ExperimentTokenCreatePage />);
    await userEvent.click(screen.getByRole('radio', { name: 'Enter a value' }));
    fireEvent.change(screen.getByLabelText('Value'), { target: { value: VALID } });
    await userEvent.click(createBtn());
    expect(await screen.findByText('This value is already in use. Choose another one.')).toBeInTheDocument();
    expect(screen.getByLabelText('Value')).toHaveValue(VALID);
  });

  it('other failures show the service message; a 403 shows the translated permission text', async () => {
    mockCreate.mockRejectedValueOnce(new Error('module_disabled'));
    render(<ExperimentTokenCreatePage />);
    await userEvent.click(createBtn());
    expect(await screen.findByText('module_disabled')).toBeInTheDocument();
    mockCreate.mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { status: 403 }));
    await userEvent.click(createBtn());
    expect(await screen.findByText(/it takes the experiments:manage permission/)).toBeInTheDocument();
  });

  it('without experiments:manage: no Create button, notice and locked form', async () => {
    setAuth(['experiments:read']);
    render(<ExperimentTokenCreatePage />);
    expect(screen.queryByRole('button', { name: 'Create token' })).toBeNull();
    expect(screen.getByRole('note').textContent).toMatch(/experiments:manage/);
    expect(document.querySelector('fieldset.form-lock')?.hasAttribute('disabled')).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(navigate).toHaveBeenCalledWith('/dashboard/routers/experiments/exp-1/token');
  });
});
