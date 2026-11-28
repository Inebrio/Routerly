import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { Pagination } from './Pagination';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string, o?: Record<string, unknown>) => (o ? `${k}:${JSON.stringify(o)}` : k) }) }));

describe('Pagination', () => {
  it('renders nothing for a single page', () => {
    const { container } = render(<Pagination page={1} totalPages={1} onPage={() => {}} />);
    expect(container.firstChild).toBeNull();
  });
  it('shows page, total and moves with the buttons; ends are disabled', () => {
    const onPage = vi.fn();
    const { rerender } = render(<Pagination page={1} totalPages={3} onPage={onPage} total="30 requests" />);
    expect(screen.getByText(/common\.pagination\.pageOf/)).toBeTruthy();
    expect(screen.getByText('30 requests')).toBeTruthy();
    expect((screen.getByText('common.pagination.previous') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByText('common.pagination.next'));
    expect(onPage).toHaveBeenCalledWith(2);
    rerender(<Pagination page={3} totalPages={3} onPage={onPage} />);
    expect((screen.getByText('common.pagination.next') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByText('common.pagination.previous'));
    expect(onPage).toHaveBeenCalledWith(2);
  });
});
