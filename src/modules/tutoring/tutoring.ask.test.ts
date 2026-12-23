import { describe, expect, it } from 'vitest';
import { countsAsAsk } from './tutoring.ask.js';

const explain = { question: null, options: null };
const scored = { question: 'Why?', options: null };
const choice = { question: 'Pick one', options: [{ text: 'Keep moving' }, { text: 'The bus pushes' }] };

describe('countsAsAsk', () => {
  it('counts a free-form question on an explanation part', () => {
    expect(countsAsAsk('message', 'Why does it keep moving?', explain)).toBe(true);
  });

  it('does not count CHECK shortcuts or empty messages', () => {
    expect(countsAsAsk('understood', 'I understand', explain)).toBe(false);
    expect(countsAsAsk('again', 'Explain again', explain)).toBe(false);
    expect(countsAsAsk('skip', 'Skip', explain)).toBe(false);
    expect(countsAsAsk('video_continue', 'Continue', explain)).toBe(false);
    expect(countsAsAsk('message', '  ', explain)).toBe(false);
  });

  it('does not count answers on a scored part, including multiple-choice taps', () => {
    expect(countsAsAsk('message', 'Their bodies keep moving', scored)).toBe(false);
    expect(countsAsAsk('message', 'A) Keep moving', choice)).toBe(false);
  });
});
