import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '../i18n';
import { ResponseObjectView } from './ResponseObjectView';
import { writeToClipboard } from '../utils/clipboard';

vi.mock('../utils/clipboard', () => ({ writeToClipboard: vi.fn(async () => {}) }));

const response = {
  object: 'chat.completion',
  choices: [{ index: 0, message: { role: 'assistant', content: 'Ciao 👋\n```js\n\tconst a = "x"\n```' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 3, completion_tokens: 0 },
  empty: [], none: null,
};
const chunks = Array.from({ length: 60 }, (_, i) => ({ at: 10 + i, data: `{"n":${i + 1}}` }));

describe('ResponseObjectView (ROUT-892)', () => {
  afterEach(() => { cleanup(); vi.mocked(writeToClipboard).mockClear(); });

  it('shows one indented object by default, line breaks drawn, no chunk on screen', () => {
    render(<ResponseObjectView response={response} chunks={chunks} />);
    const object = screen.getByRole('region', { name: 'Recomposed response' });
    expect(object.getAttribute('dir')).toBe('ltr');
    expect(object.textContent).toContain('"content": "Ciao 👋\n```js\n\tconst a = \\"x\\"\n```"');
    expect(object.textContent).toContain('"completion_tokens": 0');
    expect(object.textContent).toContain('"empty": []');
    expect(object.textContent).toContain('"none": null');
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getByRole('button', { name: 'Response' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('shows the chunks only on request, numbered with their arrival, paged', () => {
    render(<ResponseObjectView response={response} chunks={chunks} />);
    fireEvent.click(screen.getByRole('button', { name: 'Chunks (60)' }));
    const rows = screen.getAllByRole('row');
    expect(rows).toHaveLength(51); // header + one page
    expect(rows[1]!.textContent).toBe('1+10 ms{"n":1}');
    expect(screen.queryByRole('region', { name: 'Recomposed response' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getAllByRole('row')[1]!.textContent).toBe('51+60 ms{"n":51}');
  });

  it('copies valid JSON from the object view and one chunk per line from the chunk view', async () => {
    render(<ResponseObjectView response={response} chunks={chunks.slice(0, 2)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    await waitFor(() => expect(writeToClipboard).toHaveBeenCalledTimes(1));
    expect(JSON.parse(vi.mocked(writeToClipboard).mock.calls[0]![0])).toEqual(response);
    fireEvent.click(screen.getByRole('button', { name: 'Chunks (2)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    await waitFor(() => expect(writeToClipboard).toHaveBeenCalledTimes(2));
    expect(vi.mocked(writeToClipboard).mock.calls[1]![0]).toBe('{"n":1}\n{"n":2}');
  });

  it('says when the stream was cut or reported an error, and when nothing of an answer arrived', () => {
    render(<ResponseObjectView interrupted error="Overloaded" chunks={chunks.slice(0, 1)} />);
    const notices = screen.getAllByRole('status').map((n) => n.textContent);
    expect(notices).toEqual(['The stream stopped before the end: this is what had arrived.', 'The stream reported an error: Overloaded']);
    expect(screen.getByText('No response data was received.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull();
  });

  it('shows a copy failure', async () => {
    vi.mocked(writeToClipboard).mockRejectedValueOnce(new Error('denied'));
    render(<ResponseObjectView response={{ a: 1 }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    expect(await screen.findByText('Copy failed, select and copy manually.')).toBeTruthy();
  });
});
