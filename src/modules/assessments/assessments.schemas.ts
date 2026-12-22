import { z } from 'zod';

export const QUESTION_TYPES = ['multiple_choice', 'true_false', 'short_answer', 'essay'] as const;
const text = (max: number) => z.string().trim().max(max);
const option = z.object({ id: text(40).min(1), text: text(500) });

/* ───── Requests ───── */

export const createAssessmentBody = z.object({ title: text(200).min(2), instructions: text(4000).default('') });
export const generateAssessmentBody = z.object({
  title: text(200).optional(),
  instructions: text(4000).default(''),
  questionCount: z.number().int().min(1).max(30).default(10),
  types: z.array(z.enum(QUESTION_TYPES)).min(1).max(4).default([...QUESTION_TYPES]),
});
export const updateAssessmentBody = z.object({ title: text(200).min(2).optional(), instructions: text(4000).optional(), status: z.enum(['draft', 'published']).optional() });

const questionFields = {
  prompt: text(4000),
  options: z.array(option).max(8).nullable(),
  points: z.number().int().min(0).max(100),
  correctOptionId: text(40).nullable(),
  expectedAnswer: text(4000).nullable(),
  rubric: text(4000).nullable(),
};
export const createQuestionBody = z.object({ type: z.enum(QUESTION_TYPES), ...z.object(questionFields).partial().shape });
export const updateQuestionBody = z.object({ type: z.enum(QUESTION_TYPES).optional(), ...z.object(questionFields).partial().shape });

/* ───── Responses (teacher views: include the private answer key) ───── */

export const assessmentView = z.object({
  id: z.uuid(),
  courseId: z.uuid(),
  sectionId: z.uuid(),
  title: z.string(),
  instructions: z.string(),
  source: z.enum(['manual', 'ai']),
  status: z.enum(['generating', 'draft', 'published', 'failed']),
  lastError: z.string().nullable(),
  questionCount: z.number().int(),
  updatedAt: z.date(),
});
export const teacherQuestionView = z.object({
  id: z.uuid(),
  assessmentId: z.uuid(),
  position: z.number().int(),
  type: z.enum(QUESTION_TYPES),
  ...questionFields,
  updatedAt: z.date(),
});

/* ───── AI output contract ───── */

function normalizeAssessmentPlan(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const o = { ...(raw as Record<string, unknown>) };
  if (!Array.isArray(o.questions)) return o;
  o.questions = o.questions.map((q: unknown) => {
    if (!q || typeof q !== 'object' || Array.isArray(q)) return q;
    const row = { ...(q as Record<string, unknown>) };
    for (const k of ['options', 'correctOptionId', 'expectedAnswer', 'rubric'] as const) {
      if (row[k] === undefined || row[k] === '') row[k] = null;
    }
    if (typeof row.points === 'string' && Number.isFinite(Number(row.points))) row.points = Math.round(Number(row.points));
    if (typeof row.correctOptionId === 'string') row.correctOptionId = row.correctOptionId.trim();
    return row;
  });
  return o;
}

export const assessmentPlanSchema = z.preprocess(
  normalizeAssessmentPlan,
  z
    .object({
      title: z.string().min(2).max(200),
      questions: z
        .array(
          z.object({
            type: z.enum(QUESTION_TYPES),
            prompt: z.string().min(3).max(4000),
            options: z.array(z.object({ id: z.string().min(1).max(40), text: z.string().min(1).max(500) })).max(6).nullable(),
            correctOptionId: z.string().max(40).nullable(),
            expectedAnswer: z.string().max(4000).nullable(),
            rubric: z.string().max(4000).nullable(),
            points: z.number().int().min(1).max(10),
          }),
        )
        .min(1)
        .max(30),
    })
    .superRefine((plan, ctx) => {
      plan.questions.forEach((q, i) => {
        const bad = (message: string) => {
          ctx.addIssue({ code: 'custom', path: ['questions', i], message });
        };
        if (q.type === 'multiple_choice' || q.type === 'true_false') {
          if (!q.options || q.options.length < 2 || !q.options.some((o) => o.id === q.correctOptionId)) bad('choice questions need options and a valid correctOptionId');
        } else if (!q.expectedAnswer) bad('written questions need an expectedAnswer');
      });
    }),
);
export type AssessmentPlan = z.output<typeof assessmentPlanSchema>;
