import { describe, it, expect, vi } from 'vitest';
import { useState } from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { RouterTokenValueField, routerTokenValueBlocks, routerTokenErrorText, routerTokenSubmitError, type RouterTokenMode } from './RouterTokenValueField';

const VALID = 'sk-rt-7f3a9c1e5b2d8f40a6e3c9b17d5f2a8e4c0b6d9f1a3e7c5b';

function Harness({ initialMode = 'manual' as RouterTokenMode, serverError }: { initialMode?: RouterTokenMode; serverError?: string }) {
  const [mode, setMode] = useState<RouterTokenMode>(initialMode);
  const [value, setValue] = useState('');
  return (
    <>
      <RouterTokenValueField mode={mode} onModeChange={setMode} value={value} onChange={setValue} serverError={serverError} />
      <span data-testid="blocks">{String(routerTokenValueBlocks(mode, value))}</span>
    </>
  );
}

function type(value: string) {
  fireEvent.change(screen.getByLabelText('Value'), { target: { value } });
}

describe('RouterTokenValueField', () => {
  it('starts on "Generate automatically" with no value field', () => {
    render(<Harness initialMode="generate" />);
    expect(screen.getByRole('radio', { name: 'Generate automatically' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByLabelText('Value')).toBeNull();
    expect(screen.getByTestId('blocks').textContent).toBe('false');
  });

  it('switching to manual shows the hidden field with its hint and no error while empty', async () => {
    render(<Harness initialMode="generate" />);
    await userEvent.click(screen.getByRole('radio', { name: 'Enter a value' }));
    const input = screen.getByLabelText('Value');
    expect(input).toHaveAttribute('type', 'password');
    expect(screen.getByText(/Starts with \u2066sk-rt-\u2069, at least 32 characters after it/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('blocks').textContent).toBe('true');
  });

  it.each([
    ['sk-rt-ab cd' + 'x'.repeat(40), /Use only letters, digits/],
    ['rt-' + 'x'.repeat(40), /must start with "sk-rt-"/],
    ['sk-rt-mcp-' + 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6', /reserved for other credentials/],
    ['sk-rt-' + 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d'.slice(0, 31), /Too short: at least 32 characters are needed after "sk-rt-"/],
    ['sk-rt-' + 'a1b2c3d4'.repeat(16) + 'zz', /at most 128 characters in all/],
    ['sk-rt-' + 'a'.repeat(40), /Too predictable: use at least 10 different characters, no 6 equal/],
  ])('shows the translated message for %s while typing and blocks', (value, msg) => {
    render(<Harness />);
    type(value);
    expect(screen.getByRole('alert').textContent!.replace(/[\u2066\u2069]/g, '')).toMatch(msg);
    expect(screen.getByTestId('blocks').textContent).toBe('true');
  });

  it('the value reads left to right even with an RTL dashboard (ROUT-1026)', () => {
    render(<Harness />);
    expect(screen.getByLabelText('Value')).toHaveAttribute('dir', 'ltr');
  });

  it('a valid value shows no message and does not block; outer spaces are ignored', () => {
    render(<Harness />);
    type(`  ${VALID}  `);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('blocks').textContent).toBe('false');
  });

  it('shows the server error when the value has no local issue', () => {
    render(<Harness serverError="This token value is already in use. Choose another one." />);
    type(VALID);
    expect(screen.getByRole('alert').textContent).toMatch(/already in use/);
  });

  it('show/hide toggles the input type and aria-pressed', async () => {
    render(<Harness />);
    const btn = screen.getByRole('button', { name: 'Show value' });
    expect(btn).toHaveAttribute('aria-pressed', 'false');
    await userEvent.click(btn);
    expect(screen.getByLabelText('Value')).toHaveAttribute('type', 'text');
    expect(screen.getByRole('button', { name: 'Hide value' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('routerTokenValueBlocks: generate never blocks, manual blocks when empty or invalid', () => {
    expect(routerTokenValueBlocks('generate', 'junk')).toBe(false);
    expect(routerTokenValueBlocks('manual', '   ')).toBe(true);
    expect(routerTokenValueBlocks('manual', 'sk-rt-short')).toBe(true);
    expect(routerTokenValueBlocks('manual', VALID)).toBe(false);
  });

  it('routerTokenErrorText translates service codes and returns undefined for others', () => {
    let tf: ReturnType<typeof useTranslation>['t'] | undefined;
    function Grab() { tf = useTranslation().t; return null; }
    render(<Grab />);
    expect(routerTokenErrorText(tf!, 'token_taken')).toMatch(/already in use/);
    expect(routerTokenErrorText(tf!, 'validation_failed')).toMatch(/not valid/);
    expect(routerTokenErrorText(tf!, 'something_else')).toBeUndefined();
    expect(routerTokenErrorText(tf!, undefined)).toBeUndefined();
    vi.restoreAllMocks();
  });

  it('routerTokenSubmitError: token codes under the field, other validation and failures on the page, 403 as notice', () => {
    let tf: ReturnType<typeof useTranslation>['t'] | undefined;
    function Grab() { tf = useTranslation().t; return null; }
    render(<Grab />);
    const e = (o: object) => Object.assign(new Error('svc'), o);
    expect(routerTokenSubmitError(tf!, e({ status: 409, code: 'token_taken' }), 'token:write', 'f').field).toMatch(/already in use/);
    expect(routerTokenSubmitError(tf!, e({ status: 400, code: 'validation_failed', fields: [{ path: 'token' }] }), 'token:write', 'f').field).toMatch(/not valid/);
    expect(routerTokenSubmitError(tf!, e({ status: 400, code: 'validation_failed', fields: [{ path: 'labels.0' }] }), 'token:write', 'f')).toEqual({ form: 'svc' });
    expect(routerTokenSubmitError(tf!, e({ status: 403 }), 'token:write', 'f').form).toMatch(/token:write/);
    expect(routerTokenSubmitError(tf!, 'boom', 'token:write', 'f')).toEqual({ form: 'f' });
  });

  it('isolates the prefixes so right-to-left sentences keep them in order', () => {
    render(<Harness />);
    expect(screen.getByText(/Starts with/).textContent).toContain('\u2066sk-rt-\u2069');
    let tf: TFunction | undefined;
    function Grab() { tf = useTranslation().t; return null; }
    render(<Grab />);
    const reserved = routerTokenErrorText(tf!, 'token_prefix_reserved')!;
    expect(reserved).toContain('\u2066sk-rt-int-\u2069');
    expect(reserved.match(/\u2066/g)!.length).toBe(reserved.match(/\u2069/g)!.length);
    expect(routerTokenErrorText(tf!, 'token_prefix_required')).toContain('"\u2066sk-rt-\u2069"');
  });
});
