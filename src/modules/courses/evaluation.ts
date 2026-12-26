export const RATINGS = ['excellent', 'very_good', 'good', 'fair'] as const;
export type Rating = (typeof RATINGS)[number];

/**
 * Lesson rating from the share of its questions answered correctly: all → excellent, over 3/4 → very good,
 * over 1/2 → good, otherwise fair. No questions → no rating.
 * ponytail: 1/4 < share ≤ 1/2 has no band of its own in the spec; it is rated fair with ≤ 1/4.
 */
export function rateLesson(correct: number, questions: number): Rating | null {
  if (questions <= 0) return null;
  const share = correct / questions;
  return share >= 1 ? 'excellent' : share > 0.75 ? 'very_good' : share > 0.5 ? 'good' : 'fair';
}

type Counts = { completedAt: Date | null; rating: string | null; questions: number; completedQuestions: number; correct: number; completedParts: number; understoodParts: number };

/**
 * A stored evaluation's rating: the final one once the lesson is finished, else provisional over what is done so far:
 * the completed questions, or before any question is done, how many completed parts were understood.
 */
export function currentRating(e: Counts): Rating | null {
  if (e.completedAt) return (e.rating as Rating | null) ?? rateLesson(e.understoodParts, e.completedParts);
  return e.completedQuestions ? rateLesson(e.correct, e.completedQuestions) : rateLesson(e.understoodParts, e.completedParts);
}

/** What the rating is based on, for the AI context: `2 of 3 completed questions correct`. */
export function ratingBasis(e: Counts): string {
  if (e.completedAt) return e.questions ? `${e.correct} of ${e.questions} questions correct` : `${e.understoodParts} of ${e.completedParts} parts understood, no questions`;
  const left = `${e.questions - e.completedQuestions} of ${e.questions} questions left`;
  return e.completedQuestions ? `${e.correct} of ${e.completedQuestions} completed questions correct, ${left}` : `${e.understoodParts} of ${e.completedParts} completed parts understood, no questions answered yet, ${left}`;
}

/**
 * Whether the learner's message answers the part's question correctly. A tapped option is judged here against the
 * answer key (never by the model); typed answers by the tutor's judgement. null = not an answer (e.g. a question back).
 */
export function judgeAnswer(
  part: { options: { id: string; text: string }[] | null; correctOptionId: string | null },
  text: string,
  comprehension: string,
): boolean | null {
  const picked = part.options?.find((o, j) => text === `${String.fromCharCode(65 + j)}) ${o.text}`);
  if (picked && part.correctOptionId) return picked.id === part.correctOptionId;
  if (comprehension === 'understood') return true;
  if (['incorrect', 'partial', 'confused'].includes(comprehension)) return false;
  return null;
}

export const RATING_LABEL: Record<'ar' | 'en', Record<Rating, string>> = {
  en: { excellent: 'Excellent', very_good: 'Very good', good: 'Good', fair: 'Fair' },
  ar: { excellent: 'ممتاز', very_good: 'جيد جدًا', good: 'جيد', fair: 'مقبول' },
};
