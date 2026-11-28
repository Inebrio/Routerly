import { describe, it, expect } from 'vitest';
import itLocale from './it.json';

// Carlo 25/11 (ROUT-867): in italiano niente apostrofo al posto dell'accento.
describe('it.json accenti', () => {
  it('non usa e\'/a\'/i\'/o\'/u\' al posto delle lettere accentate', () => {
    const bad = JSON.stringify(itLocale).match(/\b(?:più|piu|gia|già|finche|perche|cioe|puo|cosi|pero|Intensita|attivita|funzionalita|[a-z]+(?:ita|eta))'(?=[\s,.;:)"])|\b(?:e|è|piu|gia|puo|verra|sara)'\s/g);
    expect(bad).toBeNull();
  });
});
