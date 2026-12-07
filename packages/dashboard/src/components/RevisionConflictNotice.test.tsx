import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { RevisionConflictNotice, isRevisionConflict } from './RevisionConflictNotice';
import itLocale from '../locales/it.json';

describe('RevisionConflictNotice (ROUT-1254)', () => {
  it('says the save did not happen, that unsaved changes are discarded, and offers the reload', () => {
    const onReload = vi.fn();
    render(<RevisionConflictNotice onReload={onReload} />);
    const note = screen.getByRole('status');
    expect(note).toHaveClass('notice-warning');
    expect(note).toHaveTextContent('The router changed after this page was opened: nothing was saved');
    expect(note).toHaveTextContent('Reloading discards the unsaved changes');
    const button = screen.getByRole('button', { name: 'Reload current data' });
    expect(button).toHaveClass('btn', 'btn-secondary');
    expect(button).toHaveAttribute('type', 'button');
    fireEvent.click(button);
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it('scrolls itself into view when it appears, so a long tab does not hide it', () => {
    const scrollIntoView = vi.fn();
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      render(<RevisionConflictNotice onReload={vi.fn()} />);
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center', behavior: 'smooth' });
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it('partial: says a part was saved instead', () => {
    render(<RevisionConflictNotice partial onReload={vi.fn()} />);
    const note = screen.getByRole('status');
    expect(note).toHaveTextContent('The router changed after this page was opened: part of the changes was saved, the rest was not');
    expect(note).not.toHaveTextContent('nothing was saved');
  });

  it('reloading: the button is disabled while the data is read again', () => {
    render(<RevisionConflictNotice reloading onReload={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Reload current data' })).toBeDisabled();
  });
});

describe('RevisionConflictNotice Italian copy', () => {
  it('says that reloading discards the unsaved changes, not that they are already discarded', () => {
    const discard = itLocale.common.revisionConflict.discard;
    expect(discard).toBe('Ricaricando, le modifiche non salvate vengono scartate.');
    expect(discard).toMatch(/^Ricaricando/);
  });
});

describe('isRevisionConflict', () => {
  const err = (status: number, code?: string) => Object.assign(new Error('x'), { status, code });
  it('only a 409 with code revision_conflict', () => {
    expect(isRevisionConflict(err(409, 'revision_conflict'))).toBe(true);
    expect(isRevisionConflict(err(409, 'label_taken'))).toBe(false);
    expect(isRevisionConflict(err(400, 'revision_conflict'))).toBe(false);
    expect(isRevisionConflict(new Error('x'))).toBe(false);
    expect(isRevisionConflict(undefined)).toBe(false);
  });
});
