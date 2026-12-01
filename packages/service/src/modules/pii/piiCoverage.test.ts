import { describe, it, expect } from 'vitest';
import type { PiiEntity } from '@routerly/shared';
import { PlaceholderMap, StreamingRestorer, maskMessages, restoreBody } from './reversible.js';
import { scrubPii, scrubMessages, StreamingScrubber } from './piiScrubber.js';

// Pins the examples published in docs/concepts/security.md and docs/guides/pii-protection.md
// (synthetic data only). If one fails, fix the docs together with the code.
const ALL: PiiEntity[] = ['EMAIL', 'PHONE', 'CREDIT_CARD', 'SSN', 'IBAN'];

function stream(text: string, size: number, step: number): string {
  const s = new StreamingScrubber({ entities: ALL, outputBufferSize: size });
  let out = '';
  for (let i = 0; i < text.length; i += step) out += s.push(text.slice(i, i + step));
  return out + s.flush();
}

describe('documented PII behaviour', () => {
  it('redacts with fixed placeholders and a custom pattern', () => {
    const r = scrubPii('Write to jane.doe@example.com or call +39 333 1234567. Card 4111 1111 1111 1111, SSN 123-45-6789. Order ORD-4411.', ALL, ['ORD-\\d+']);
    expect(r.text).toBe('Write to [EMAIL] or call [PHONE_NUMBER]. Card [CREDIT_CARD], SSN [SSN]. Order [REDACTED].');
    expect(r.counts).toEqual({ EMAIL: 1, PHONE: 1, CREDIT_CARD: 1, SSN: 1, CUSTOM: 1 });
  });

  it('is one-way: the output holds no trace of the original value', () => {
    expect(JSON.stringify(scrubPii('bob@example.com', ALL))).not.toContain('bob');
  });

  it('request side: scans string content only', () => {
    const r = scrubMessages([
      { role: 'system', content: 'Admin is root@example.com' },
      { role: 'user', content: [{ type: 'text', text: 'mail bob@example.com' }] },
      { role: 'assistant', content: null, tool_calls: [{ function: { arguments: '{"to":"bob@example.com"}' } }] },
    ], { entities: ALL });
    expect(r.scanned).toBe(1);
    expect(JSON.stringify(r.messages)).toContain('Admin is [EMAIL]');
    expect(JSON.stringify(r.messages)).toContain('mail bob@example.com');
    expect(JSON.stringify(r.messages)).toContain('{\\"to\\":\\"bob@example.com\\"}');
  });

  it('streaming: entities split across chunks are masked', () => {
    expect(stream('{"email":"bob@example.com","ssn":"123-45-6789"}', 30, 3)).toBe('{"email":"[EMAIL]","ssn":"[SSN]"}');
    expect(stream('Contact jane.doe@example.com or +39 333 1234567 today', 30, 4)).toBe('Contact [EMAIL] or [PHONE_NUMBER] today');
  });

  it('known detection limits', () => {
    expect(scrubPii('bob@mail.example.co.uk', ALL).text).toBe('[EMAIL].co.uk');
    expect(scrubPii('DE89 3704 0044 0532 0130 00', ALL).text).toBe('DE89 [CREDIT_CARD] 00');
    expect(scrubPii('DE89 3704 0044 0532 0130 00', ['IBAN']).text).toBe('[IBAN]');
    expect(scrubPii('DE89370400440532013000', ALL).text).toBe('[IBAN]');
    expect(scrubPii('ssn 123456789', ALL).text).toBe('ssn 123456789');
  });

  it('reversible mode: masks, restores in the answer and in a split stream', () => {
    const map = new PlaceholderMap();
    const r = maskMessages([{ role: 'user', content: 'Mail a@x.com and b@x.com, again a@x.com' }], { entities: ['EMAIL'], customPatterns: [] }, map);
    expect((r.messages[0] as { content: string }).content).toBe('Mail [EMAIL_1] and [EMAIL_2], again [EMAIL_1]');
    const body = { choices: [{ message: { content: 'Reply to [EMAIL_1]' } }] };
    restoreBody(body, map);
    expect(body.choices[0]!.message.content).toBe('Reply to a@x.com');
    const st = new StreamingRestorer(map);
    let out = '';
    for (const c of ['Reply to [EMA', 'IL_1] now']) out += st.push(c);
    expect(out + st.drain()).toBe('Reply to a@x.com now');
  });
});
