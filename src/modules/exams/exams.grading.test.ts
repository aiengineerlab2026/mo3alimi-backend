import { describe, expect, it } from 'vitest';
import { gradeChoice, gradeMatching, roundMarks, shuffleOrder, weaknesses } from './exams.grading.js';

describe('exam grading', () => {
  it('shuffles the right column into a real permutation', () => {
    for (let n = 2; n <= 8; n++) {
      const s = shuffleOrder(n);
      expect([...s].sort((a, b) => a - b)).toEqual(Array.from({ length: n }, (_, i) => i));
      expect(s.some((v, i) => v !== i)).toBe(true);
    }
  });

  it('grades matching per correct pair through the shuffle, ignoring malformed answers', () => {
    const shuffle = [2, 0, 1]; // shown: pair 2, pair 0, pair 1
    expect(gradeMatching(3, shuffle, [1, 2, 0])).toBe(3); // left 0 → shown 1 (pair 0) …
    expect(gradeMatching(3, shuffle, [1, 0, 2])).toBe(1);
    expect(gradeMatching(3, shuffle, [1, -1, -1])).toBe(1); // unmatched lefts never count
    expect(gradeMatching(4, shuffle, [1, 0, 2])).toBe(1.5); // 4/3 rounded to halves
    expect(gradeMatching(3, shuffle, 'x')).toBe(0);
  });

  it('grades choices by the key and keeps marks in range', () => {
    expect(gradeChoice(2, 'b', 'b')).toBe(2);
    expect(gradeChoice(2, 'b', 'a')).toBe(0);
    expect(roundMarks(7, 5)).toBe(5);
    expect(roundMarks(-1)).toBe(0);
  });

  it('ranks weaknesses by first-attempt accuracy', () => {
    const w = weaknesses([
      { key: 'fractions', marks: 1, max: 4 },
      { key: 'fractions', marks: 0, max: 4 },
      { key: 'addition', marks: 3, max: 3 },
      { key: null, marks: 0, max: 2 },
    ]);
    expect(w).toEqual([
      { key: 'fractions', accuracy: 13, answers: 2 },
      { key: 'addition', accuracy: 100, answers: 1 },
    ]);
  });
});
