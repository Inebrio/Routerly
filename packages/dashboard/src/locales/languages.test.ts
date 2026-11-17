import { describe, it, expect } from 'vitest';
import { SUPPORTED_LANGUAGE_CODES } from '@routerly/shared';
import { SUPPORTED_LANGUAGES } from './languages';

describe('SUPPORTED_LANGUAGES', () => {
  it('lists exactly the codes the service accepts as defaultLanguage', () => {
    expect(SUPPORTED_LANGUAGES.map(l => l.code).sort()).toEqual([...SUPPORTED_LANGUAGE_CODES].sort());
  });
});
