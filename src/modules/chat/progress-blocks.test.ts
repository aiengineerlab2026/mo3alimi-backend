import { describe, expect, it } from 'vitest';
import { courseProgress, progressFixer } from './progress-blocks.js';

const facts = [
  { course: 'Mathermatics Bedaya', percent: 6, done: 1, total: 18 },
  { course: 'Science', percent: 50, done: 4, total: 8 },
];
const stream = (chunks: string[]) => {
  const f = progressFixer(facts);
  return chunks.map((c) => f.push(c)).join('') + f.flush();
};

describe('progressFixer', () => {
  it('replaces the model’s numbers with the real whole-course progress, even across chunk boundaries', () => {
    const out = stream(['Here you go:\n``', '`progress\n{"course": "mathermatics bedaya", "per', 'cent": 100, "done": 2, "total": 9}\n``', '`\nKeep going!']);
    expect(out).toBe('Here you go:\n```progress\n{"course":"Mathermatics Bedaya","percent":6,"done":1,"total":18}\n```\nKeep going!');
  });

  it('drops blocks for unknown courses and unfinished blocks, and leaves other code alone', () => {
    expect(stream(['```progress\n{"course": "History", "percent": 90}\n```ok'])).toBe('ok');
    expect(stream(['text ```js\nx\n``` more ```progress\n{"course": "Sci'])).toBe('text ```js\nx\n``` more ');
  });
});

describe('staff progress charts', () => {
  const staff = [
    { course: 'Algebra', percent: 6, done: 1, total: 18, tag: 'S1', learner: 'Younus Alaa' },
    { course: 'Algebra', percent: 50, done: 9, total: 18, tag: 'S2', learner: 'Lina "L" Haddad' },
  ];
  const run = (text: string) => {
    const f = progressFixer(staff);
    return f.push(text) + f.flush();
  };

  it('matches the learner by tag and writes the real numbers with their name (safely escaped)', () => {
    expect(run('```progress\n{"learner": "[S2]", "course": "Algebra", "percent": 100}\n```')).toBe('```progress\n{"learner":"Lina \\"L\\" Haddad","course":"Algebra","percent":50,"done":9,"total":18}\n```');
  });

  it('drops a block for an unknown learner or with no learner', () => {
    expect(run('a```progress\n{"learner": "[S9]", "course": "Algebra"}\n```b')).toBe('ab');
    expect(run('a```progress\n{"course": "Algebra"}\n```b')).toBe('ab');
  });
});

describe('courseProgress', () => {
  const lessons = [{ id: 'l1', parts: 9 }, { id: 'empty', parts: 0 }, { id: 'l2', parts: 9 }];
  it('weighs lessons with parts equally and counts parts done', () => {
    expect(courseProgress(lessons, null)).toEqual({ percent: 0, done: 0, total: 18 });
    expect(courseProgress(lessons, { lessonId: 'l1', partIndex: 1, status: 'active' })).toEqual({ percent: 6, done: 1, total: 18 });
    expect(courseProgress(lessons, { lessonId: 'l2', partIndex: 0, status: 'active' })).toEqual({ percent: 50, done: 9, total: 18 });
    expect(courseProgress(lessons, { lessonId: 'l2', partIndex: 3, status: 'finished' })).toEqual({ percent: 100, done: 18, total: 18 });
    expect(courseProgress([], { lessonId: 'x', partIndex: 1, status: 'active' })).toEqual({ percent: 0, done: 0, total: 0 }); // never 100% by accident
  });
});
