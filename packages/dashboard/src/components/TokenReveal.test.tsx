import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { TokenReveal } from './TokenReveal';

const copy = vi.fn();
vi.mock('../utils/clipboard', () => ({ writeToClipboard: (v: string) => copy(v) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));

describe('TokenReveal', () => {
  beforeEach(() => { copy.mockReset(); });
  afterEach(() => { vi.useRealTimers(); });

  it('shows the token, copies it, and goes back to Copy after 2 seconds', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    copy.mockResolvedValueOnce(undefined);
    render(<TokenReveal token="tok-123" openLabel="Open it" onOpen={() => {}} />);
    expect(screen.getByText('tok-123')).toBeTruthy();
    fireEvent.click(screen.getByText('routers.general.tokenReveal.copy'));
    expect(await screen.findByText('routers.general.tokenReveal.copied')).toBeTruthy();
    expect(copy).toHaveBeenCalledWith('tok-123');
    act(() => { vi.advanceTimersByTime(2100); });
    expect(await screen.findByText('routers.general.tokenReveal.copy')).toBeTruthy();
  });

  it('keeps the token on screen and says so when the clipboard refuses', async () => {
    copy.mockRejectedValueOnce(new Error('denied'));
    render(<TokenReveal token="tok-123" openLabel="Open it" onOpen={() => {}} />);
    fireEvent.click(screen.getByText('routers.general.tokenReveal.copy'));
    expect((await screen.findByRole('alert')).textContent).toBe('routers.general.errors.copyFailed');
    expect(screen.getByText('tok-123')).toBeTruthy();
    expect(screen.queryByText('routers.general.tokenReveal.copied')).toBeNull();
  });

  it('opens with the label given by the caller', async () => {
    const onOpen = vi.fn();
    render(<TokenReveal token="t" openLabel="Open it" onOpen={onOpen} />);
    fireEvent.click(screen.getByText('Open it'));
    await waitFor(() => expect(onOpen).toHaveBeenCalledOnce());
  });
});
