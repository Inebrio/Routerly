import { describe, it, expect, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CollapsibleGuide } from './CollapsibleGuide';

const KEY = 'lr-test-guide:u-1';

afterEach(() => localStorage.clear());

function renderGuide(key = KEY) {
  return render(
    <CollapsibleGuide storageKey={key} title="Guide title">
      <p>Guide body text</p>
    </CollapsibleGuide>,
  );
}

describe('CollapsibleGuide', () => {
  it('opens by default and keeps the title visible', () => {
    renderGuide();
    expect(screen.getByRole('button', { name: 'Guide title' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Guide body text')).toBeVisible();
  });

  it('folds to the title and reopens on click, saving the choice', async () => {
    renderGuide();
    const toggle = screen.getByRole('button', { name: 'Guide title' });
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText('Guide body text')).not.toBeVisible();
    expect(localStorage.getItem(KEY)).toBe('false');
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(localStorage.getItem(KEY)).toBe('true');
  });

  it('restores the saved fold on the next render', () => {
    localStorage.setItem(KEY, 'false');
    renderGuide();
    expect(screen.getByRole('button', { name: 'Guide title' })).toHaveAttribute('aria-expanded', 'false');
  });

  it('a saved value that is not a boolean counts as open', () => {
    localStorage.setItem(KEY, '"1"');
    renderGuide();
    expect(screen.getByRole('button', { name: 'Guide title' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('unreadable JSON counts as open', () => {
    localStorage.setItem(KEY, '{oops');
    renderGuide();
    expect(screen.getByRole('button', { name: 'Guide title' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('keeps separate choices per storage key (per user)', async () => {
    renderGuide('lr-test-guide:u-1');
    await userEvent.click(screen.getByRole('button', { name: 'Guide title' }));
    expect(localStorage.getItem('lr-test-guide:u-1')).toBe('false');
    expect(localStorage.getItem('lr-test-guide:u-2')).toBeNull();
  });
});
