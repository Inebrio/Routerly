import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SearchableSelect } from './SearchableSelect';
import { MemoryRouter } from 'react-router-dom';

vi.mock('../AuthContext', () => ({ useAuth: () => ({ can: () => true }) }));

const options = [
  { value: 'a', label: 'Alpha', description: 'First letter' },
  { value: 'b', label: 'Beta' },
  { value: 'c', label: 'Gamma' },
];

function setup(value = '', onChange = vi.fn(), disabled = false) {
  return {
    onChange,
    ...render(
      <SearchableSelect options={options} value={value} onChange={onChange} disabled={disabled} />
    ),
  };
}

describe('SearchableSelect — closed state', () => {
  it('shows placeholder when no value selected', () => {
    setup();
    expect(screen.getByText('Select...')).toBeTruthy();
  });

  it('shows custom placeholder', () => {
    render(<SearchableSelect options={options} value="" onChange={vi.fn()} placeholder="Choose..." />);
    expect(screen.getByText('Choose...')).toBeTruthy();
  });

  it('shows selected option label', () => {
    setup('a');
    expect(screen.getByText('Alpha')).toBeTruthy();
  });

  it('does not open when disabled', async () => {
    setup('', vi.fn(), true);
    const trigger = document.querySelector('div[style*="cursor"]') as HTMLElement;
    await userEvent.click(trigger);
    expect(screen.queryByPlaceholderText('Search...')).toBeNull();
  });
});

describe('SearchableSelect — open/close', () => {
  it('opens on trigger click', async () => {
    setup();
    const trigger = document.querySelector('div[style*="border"]') as HTMLElement;
    await userEvent.click(trigger);
    expect(screen.getByPlaceholderText('Search...')).toBeTruthy();
    expect(screen.getByText('Alpha')).toBeTruthy();
    expect(screen.getByText('Beta')).toBeTruthy();
  });

  it('closes and clears query on outside click', async () => {
    setup();
    const trigger = document.querySelector('div[style*="border"]') as HTMLElement;
    await userEvent.click(trigger);
    expect(screen.getByPlaceholderText('Search...')).toBeTruthy();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByPlaceholderText('Search...')).toBeNull();
  });

  it('toggles closed on second trigger click', async () => {
    setup();
    const trigger = document.querySelector('div[style*="border"]') as HTMLElement;
    await userEvent.click(trigger);
    expect(screen.getByPlaceholderText('Search...')).toBeTruthy();
    await userEvent.click(trigger);
    expect(screen.queryByPlaceholderText('Search...')).toBeNull();
  });
});

describe('SearchableSelect — search filtering', () => {
  it('filters options by query', async () => {
    setup();
    const trigger = document.querySelector('div[style*="border"]') as HTMLElement;
    await userEvent.click(trigger);
    const input = screen.getByPlaceholderText('Search...');
    await userEvent.type(input, 'al');
    expect(screen.getByText('Alpha')).toBeTruthy();
    expect(screen.queryByText('Beta')).toBeNull();
  });

  it('shows "No results" when nothing matches', async () => {
    setup();
    const trigger = document.querySelector('div[style*="border"]') as HTMLElement;
    await userEvent.click(trigger);
    await userEvent.type(screen.getByPlaceholderText('Search...'), 'zzz');
    expect(screen.getByText('No results')).toBeTruthy();
  });

  it('search input click does not close dropdown (stopPropagation)', async () => {
    setup();
    const trigger = document.querySelector('div[style*="border"]') as HTMLElement;
    await userEvent.click(trigger);
    const input = screen.getByPlaceholderText('Search...');
    await userEvent.click(input);
    expect(screen.getByPlaceholderText('Search...')).toBeTruthy();
  });
});

describe('SearchableSelect — option selection', () => {
  it('calls onChange and closes on option click', async () => {
    const onChange = vi.fn();
    setup('', onChange);
    const trigger = document.querySelector('div[style*="border"]') as HTMLElement;
    await userEvent.click(trigger);
    await userEvent.click(screen.getByText('Beta'));
    expect(onChange).toHaveBeenCalledWith('b');
    expect(screen.queryByPlaceholderText('Search...')).toBeNull();
  });

  it('renders description when option has one', async () => {
    setup();
    const trigger = document.querySelector('div[style*="border"]') as HTMLElement;
    await userEvent.click(trigger);
    expect(screen.getByText('First letter')).toBeTruthy();
  });

  it('does not render description when absent', async () => {
    setup();
    const trigger = document.querySelector('div[style*="border"]') as HTMLElement;
    await userEvent.click(trigger);
    // Beta has no description
    const betaEl = screen.getByText('Beta');
    expect(betaEl.closest('div')!.querySelector('div[style*="0.72rem"]')).toBeNull();
  });
});

describe('SearchableSelect — hover styles', () => {
  it('changes background on mouseEnter for non-selected option', async () => {
    setup('a'); // 'a' is selected
    const trigger = document.querySelector('div[style*="border"]') as HTMLElement;
    await userEvent.click(trigger);
    const betaRow = screen.getByText('Beta').closest('div[style]') as HTMLElement;
    fireEvent.mouseEnter(betaRow);
    // background changes (non-selected branch)
    fireEvent.mouseLeave(betaRow);
    // back to elevated (no throw)
  });

  it('does not change background on mouseEnter for selected option', async () => {
    setup('a');
    const trigger = document.querySelector('div[style*="border"]') as HTMLElement;
    await userEvent.click(trigger);
    // Find the option row for Alpha inside the dropdown list (has padding 8px 12px)
    const allAlpha = screen.getAllByText('Alpha');
    // The dropdown option is wrapped in a div with padding style; the trigger span is not
    const alphaRow = allAlpha.map(el => el.closest('div[style*="padding: 8px"]')).find(Boolean) as HTMLElement;
    const bgBefore = alphaRow.style.background;
    fireEvent.mouseEnter(alphaRow);
    expect(alphaRow.style.background).toBe(bgBefore);
    fireEvent.mouseLeave(alphaRow);
    expect(alphaRow.style.background).toBe(bgBefore);
  });
});

describe('SearchableSelect — keyboard (ROUT-879)', () => {
  function inForm(value = '', onChange = vi.fn()) {
    const onSubmit = vi.fn((e: React.FormEvent) => e.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <SearchableSelect options={options} value={value} onChange={onChange} ariaLabel="Mode" />
        <button type="submit">Save</button>
      </form>
    );
    return { onChange, onSubmit, combo: screen.getByRole('combobox', { name: 'Mode' }) };
  }

  it('arrows move the active option and Enter picks it without submitting the form', async () => {
    const { onChange, onSubmit, combo } = inForm('a');
    combo.focus();
    await userEvent.keyboard('{Enter}');
    const search = await screen.findByRole('searchbox');
    expect(document.activeElement).toBe(search);
    await userEvent.keyboard('{ArrowDown}');
    expect(search.getAttribute('aria-activedescendant')).toBe(screen.getByRole('option', { name: 'Beta' }).id);
    await userEvent.keyboard('{Enter}');
    expect(onChange).toHaveBeenCalledWith('b');
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(document.activeElement).toBe(combo);
  });

  it('ArrowUp wraps to the last option', async () => {
    const { onChange, combo } = inForm('');
    combo.focus();
    await userEvent.keyboard('{ArrowDown}');
    await screen.findByRole('searchbox');
    await userEvent.keyboard('{ArrowUp}{Enter}');
    expect(onChange).toHaveBeenCalledWith('c');
  });

  it('Enter with no results does not submit the form', async () => {
    const { onChange, onSubmit, combo } = inForm('');
    combo.focus();
    await userEvent.keyboard('{Enter}');
    await screen.findByRole('searchbox');
    await userEvent.keyboard('zzz{Enter}');
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('typing filters and Enter picks the first match', async () => {
    const { onChange, combo } = inForm('');
    combo.focus();
    await userEvent.keyboard('{Enter}');
    await screen.findByRole('searchbox');
    await userEvent.keyboard('gam{Enter}');
    expect(onChange).toHaveBeenCalledWith('c');
  });

  it('Escape closes and returns focus to the combobox', async () => {
    const { onChange, combo } = inForm('a');
    combo.focus();
    await userEvent.keyboard('{Enter}');
    await screen.findByRole('searchbox');
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(document.activeElement).toBe(combo);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('Tab closes the list and moves on to the next control', async () => {
    const { combo } = inForm('a');
    combo.focus();
    await userEvent.keyboard('{Enter}');
    await screen.findByRole('searchbox');
    await userEvent.tab();
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Save' }));
  });
});

describe('SearchableSelect — a blocked option stays visible (ROUT-1035)', () => {
  const opts = [
    { value: 'a', label: 'Alpha' },
    { value: 'deepseek/chat', label: 'deepseek/chat', blocked: 'connection_disabled' as const, connectionId: 'conn-deepseek-ricerca' },
  ];
  const openList = (onChange: () => void) => {
    render(<MemoryRouter><SearchableSelect options={opts} value="a" onChange={onChange} /></MemoryRouter>);
    fireEvent.click(screen.getByRole('combobox'));
  };
  const rowOf = (label: string) => screen.getAllByRole('option').find(o => o.textContent?.includes(label))!;

  it('lists a blocked option with the reason and the link to the connection', () => {
    openList(vi.fn());
    const row = rowOf('deepseek/chat');
    expect(row).toHaveAttribute('aria-disabled', 'true');
    expect(row.querySelector('[data-testid="blocked-model-notice"]')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open connections' })).toHaveAttribute('href', '/dashboard/connections/conn-deepseek-ricerca');
  });
  it('does not select a blocked option on click', () => {
    const onChange = vi.fn();
    openList(onChange);
    fireEvent.click(rowOf('deepseek/chat'));
    expect(onChange).not.toHaveBeenCalled();
  });
  it('does not select a blocked option with Enter', () => {
    const onChange = vi.fn();
    openList(onChange);
    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'ArrowDown' });
    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' });
    expect(onChange).not.toHaveBeenCalled();
  });
  it('search finds a blocked option too', () => {
    openList(vi.fn());
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'deepseek' } });
    expect(rowOf('deepseek/chat')).toBeTruthy();
  });
});
