import { describe, expect, it } from 'vitest';
import { firstSentences } from './courses.service.js';

describe('firstSentences', () => {
  it('keeps at most n sentences in English and Arabic', () => {
    expect(firstSentences('One. Two! Three? Four. Five. Six. Seven.', 5)).toBe('One. Two! Three? Four. Five.');
    expect(firstSentences('أولاً جملة. ثانياً جملة؟ ثالثاً\nرابعاً. خامساً. سادساً.', 5)).toBe('أولاً جملة. ثانياً جملة؟ ثالثاً رابعاً. خامساً.');
    expect(firstSentences('No end mark', 5)).toBe('No end mark');
  });
});
