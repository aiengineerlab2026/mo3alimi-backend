import { describe, expect, it } from 'vitest';
import { currentRating, judgeAnswer, rateLesson } from './evaluation.js';

describe('rateLesson', () => {
  it('maps the share of correct answers to a rating', () => {
    expect(rateLesson(4, 4)).toBe('excellent');
    expect(rateLesson(7, 8)).toBe('very_good');
    expect(rateLesson(3, 4)).toBe('good'); // exactly 3/4 is not "more than"
    expect(rateLesson(3, 5)).toBe('good');
    expect(rateLesson(2, 4)).toBe('fair'); // exactly 1/2
    expect(rateLesson(1, 4)).toBe('fair');
    expect(rateLesson(0, 3)).toBe('fair');
    expect(rateLesson(0, 0)).toBeNull();
  });
});

describe('judgeAnswer', () => {
  const part = { options: [{ id: 'a', text: '4' }, { id: 'b', text: '5' }], correctOptionId: 'b' };
  it('judges tapped options by the key, whatever the model says', () => {
    expect(judgeAnswer(part, 'B) 5', 'incorrect')).toBe(true);
    expect(judgeAnswer(part, 'A) 4', 'understood')).toBe(false);
  });
  it('uses the tutor judgement for typed answers, and ignores non-answers', () => {
    expect(judgeAnswer({ options: null, correctOptionId: null }, 'five', 'understood')).toBe(true);
    expect(judgeAnswer({ options: null, correctOptionId: null }, 'four', 'incorrect')).toBe(false);
    expect(judgeAnswer({ options: null, correctOptionId: null }, 'what is a sum?', 'unknown')).toBeNull();
  });
});

describe('currentRating', () => {
  const base = { completedAt: null, rating: null, questions: 4, completedQuestions: 0, correct: 0, completedParts: 0, understoodParts: 0 };
  it('rates an unfinished lesson on its completed questions, else on the parts understood so far', () => {
    expect(currentRating(base)).toBeNull();
    expect(currentRating({ ...base, completedParts: 1, understoodParts: 1 })).toBe('excellent');
    expect(currentRating({ ...base, completedParts: 2, understoodParts: 1, completedQuestions: 2, correct: 2 })).toBe('excellent');
    expect(currentRating({ ...base, completedQuestions: 2, correct: 1 })).toBe('fair');
  });
  it('keeps the final rating once finished', () => {
    expect(currentRating({ ...base, completedAt: new Date(), rating: 'good', completedQuestions: 4, correct: 1 })).toBe('good');
  });
});
