import { randomInt } from 'node:crypto';

/** A random order for the right column of a matching question, never the identity when it can be avoided. */
export function shuffleOrder(n: number): number[] {
  const order = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [order[i], order[j]] = [order[j] as number, order[i] as number];
  }
  if (n > 1 && order.every((v, i) => v === i)) order.push(order.shift() as number);
  return order;
}

/** Marks for a matching answer: `answer[i]` is the displayed right index picked for left i. Partial credit per pair. */
export function gradeMatching(marks: number, shuffle: number[], answer: unknown): number {
  if (!Array.isArray(answer) || !shuffle.length) return 0;
  const right = shuffle.filter((pair, i) => answer[pair] === i).length;
  return roundMarks((marks * right) / shuffle.length);
}

export const gradeChoice = (marks: number, correctOptionId: string | null, answer: unknown) => (typeof answer === 'string' && answer === correctOptionId ? marks : 0);

/** Marks are kept to halves (2.5 of 4), within 0..max. */
export const roundMarks = (v: number, max = Number.POSITIVE_INFINITY) => Math.min(max, Math.max(0, Math.round(v * 2) / 2));

/** Each question's first-attempt share of marks, summed per key (lesson, topic): weakest first. */
export function weaknesses<K extends string>(rows: { key: K | null; marks: number; max: number }[]) {
  const by = new Map<K, { marks: number; max: number; answers: number }>();
  for (const r of rows) {
    if (!r.key || r.max <= 0) continue;
    const cur = by.get(r.key) ?? { marks: 0, max: 0, answers: 0 };
    by.set(r.key, { marks: cur.marks + r.marks, max: cur.max + r.max, answers: cur.answers + 1 });
  }
  return [...by.entries()].map(([key, v]) => ({ key, accuracy: Math.round((v.marks / v.max) * 100), answers: v.answers })).sort((a, b) => a.accuracy - b.accuracy);
}
