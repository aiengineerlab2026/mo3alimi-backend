import { describe, expect, it } from 'vitest';
import { ttsLanguageCode } from './gemini.js';

describe('ttsLanguageCode', () => {
  it('uses Modern Standard Arabic, not Egyptian dialect', () => {
    expect(ttsLanguageCode('ar')).toBe('ar-XA');
    expect(ttsLanguageCode('en')).toBe('en-US');
    expect(ttsLanguageCode(undefined)).toBe('en-US');
  });
});
