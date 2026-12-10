import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { SearchableSelect } from './SearchableSelect';
import { MultiSelect } from './MultiSelect';
import { BlockedModelNotice } from './BlockedModelNotice';
import { fireEvent } from '@testing-library/react';
import type { BlockedReason } from '../utils/models';

let allowed = true;
vi.mock('../AuthContext', () => ({ useAuth: () => ({ can: () => allowed }) }));

beforeEach(() => { allowed = true; });
const opts = (blocked: BlockedReason) => [{ value: 'ok', label: 'ok' }, { value: 'x', label: 'x', blocked }];

describe('SearchableSelect with a blocked value (ROUT-898)', () => {
  const show = (blocked: BlockedReason, value = 'x') =>
    render(<MemoryRouter><SearchableSelect options={opts(blocked)} value={value} onChange={vi.fn()} /></MemoryRouter>);

  it('shows the value with badge, one help line and the link to Models', () => {
    show('disabled');
    expect(screen.getByRole('combobox')).toHaveTextContent('x');
    const note = screen.getByTestId('blocked-model-notice');
    expect(note.querySelector('.badge-warning')).toHaveTextContent('Disabled');
    expect(note).toHaveTextContent(/receives no traffic/);
    expect(screen.getByRole('link', { name: 'Open models' })).toHaveAttribute('href', '/dashboard/models/x');
  });
  it('connection disabled links to Connections', () => {
    show('connection_disabled');
    expect(screen.getByRole('link', { name: 'Open connections' })).toHaveAttribute('href', '/dashboard/connections');
  });
  it('a blocked option opens the connection named by its connection id (ROUT-1035)', () => {
    render(<MemoryRouter><SearchableSelect options={[{ value: 'deepseek/deepseek-chat', label: 'deepseek/deepseek-chat', blocked: 'connection_disabled', connectionId: 'conn-deepseek-ricerca' }]} value="deepseek/deepseek-chat" onChange={vi.fn()} /></MemoryRouter>);
    expect(screen.getByRole('link', { name: 'Open connections' })).toHaveAttribute('href', '/dashboard/connections/conn-deepseek-ricerca');
  });
  it('no permission: text without link', () => {
    allowed = false;
    show('disabled');
    expect(screen.getByTestId('blocked-model-notice')).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
  });
  it('missing and wrong kind have their own badge and no link', () => {
    const { unmount } = show('missing');
    expect(screen.getByTestId('blocked-model-notice')).toHaveTextContent('Not found');
    expect(screen.queryByRole('link')).toBeNull();
    unmount();
    show('wrong_kind');
    expect(screen.getByTestId('blocked-model-notice')).toHaveTextContent('Wrong type');
  });
  it('lists a blocked option as a disabled row, and no notice for a routable value', () => {
    show('disabled', 'ok');
    expect(screen.queryByTestId('blocked-model-notice')).toBeNull();
    fireEvent.click(screen.getByRole('combobox'));
    const rows = screen.getAllByRole('option');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain('ok');
    expect(rows[1]).toHaveAttribute('aria-disabled', 'true');
  });
});

describe('BlockedModelNotice deep links (ROUT-1035)', () => {
  it('a blocked model links to its own page', () => {
    render(<MemoryRouter><BlockedModelNotice reason="disabled" modelId="deepseek/chat" /></MemoryRouter>);
    expect(screen.getByRole('link', { name: 'Open models' })).toHaveAttribute('href', '/dashboard/models/deepseek%2Fchat');
  });
  it('a disabled connection links to that connection by its id, not the model prefix', () => {
    render(<MemoryRouter><BlockedModelNotice reason="connection_disabled" modelId="deepseek/deepseek-chat" connectionId="conn-deepseek-ricerca" /></MemoryRouter>);
    expect(screen.getByRole('link', { name: 'Open connections' })).toHaveAttribute('href', '/dashboard/connections/conn-deepseek-ricerca');
  });
  it('a disabled connection without a known id links to the connections list', () => {
    render(<MemoryRouter><BlockedModelNotice reason="connection_disabled" modelId="deepseek/deepseek-chat" /></MemoryRouter>);
    expect(screen.getByRole('link', { name: 'Open connections' })).toHaveAttribute('href', '/dashboard/connections');
  });
  it('without a model id the link stays at the page', () => {
    render(<MemoryRouter><BlockedModelNotice reason="disabled" /></MemoryRouter>);
    expect(screen.getByRole('link', { name: 'Open models' })).toHaveAttribute('href', '/dashboard/models');
  });
});

describe('MultiSelect with a blocked value (ROUT-898)', () => {
  it('keeps the chip, warns with a deep link, and lists blocked options as disabled rows (ROUT-1035)', () => {
    render(<MemoryRouter><MultiSelect options={[...opts('disabled'), { value: 'y', label: 'y', blocked: 'disabled' as const }]} value={['x']} onChange={vi.fn()} ariaLabel="m" /></MemoryRouter>);
    expect(screen.getByRole('button', { name: /remove x/i })).toBeInTheDocument();
    expect(screen.getByTestId('blocked-model-notice')).toHaveTextContent('x');
    expect(screen.getByRole('link', { name: 'Open models' })).toHaveAttribute('href', '/dashboard/models/x');
    fireEvent.click(screen.getByRole('button', { name: 'm' }));
    const rows = screen.getAllByRole('option');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toBe('ok');
    expect(rows[1]).toHaveAttribute('aria-disabled', 'true');
    expect(rows[1]!.textContent).toContain('y');
    expect(rows[1]!.querySelector('[data-testid="blocked-model-notice"]')).toBeTruthy();
  });
  it('never selects a blocked option', () => {
    const onChange = vi.fn();
    render(<MemoryRouter><MultiSelect options={[{ value: 'y', label: 'y', blocked: 'disabled' as const }]} value={[]} onChange={onChange} ariaLabel="m" /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'm' }));
    fireEvent.click(screen.getByRole('option'));
    expect(onChange).not.toHaveBeenCalled();
  });
});
