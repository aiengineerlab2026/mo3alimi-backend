import { inArray } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { lessonEvaluations } from '../../db/schema.js';
import { currentRating, ratingBasis } from '../courses/evaluation.js';

type Evaluation = typeof lessonEvaluations.$inferSelect;

/** Lesson evaluations of the given (already caller-scoped) learner sessions. */
export async function loadEvaluations(db: Db, sessionIds: string[]): Promise<Evaluation[]> {
  return sessionIds.length ? db.select().from(lessonEvaluations).where(inArray(lessonEvaluations.sessionId, sessionIds)) : [];
}

/** One session's evaluations in course order: `lesson 1 "Addition": very_good (3 of 4 correct)`, unfinished ones rated so far; '' when none. */
export function evaluationText(evals: Evaluation[], sessionId: string, lessons: { id: string; title: string }[], clip: (s: string, n: number) => string): string {
  return lessons
    .flatMap((l, i) => {
      const e = evals.find((x) => x.sessionId === sessionId && x.lessonId === l.id);
      const r = e && currentRating(e);
      if (!e || !r) return [];
      const extra = e.advancedQuestions ? `, asked ${e.advancedQuestions} good advanced question${e.advancedQuestions === 1 ? '' : 's'}` : '';
      return [`lesson ${i + 1} "${clip(l.title, 60)}": ${e.completedAt ? r : `unfinished, ${r} so far`} (${ratingBasis(e)}${extra})`];
    })
    .join('; ');
}
