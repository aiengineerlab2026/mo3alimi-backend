import { z } from 'zod';

export const QUESTION_TYPES = ['free_text', 'multiple_choice', 'matching'] as const;
export const MAX_QUESTIONS = 100;
const text = (max: number) => z.string().trim().max(max);
const lang = z.enum(['ar', 'en']);
const tag = { lessonId: z.uuid().nullable().default(null), topic: text(120).default('') };

/** One question as the teacher (or the AI) writes it. Every type carries its answer key and its marks. */
export const questionInput = z.discriminatedUnion('type', [
  z.object({ type: z.literal('free_text'), prompt: text(4000).min(1), marks: z.number().int().min(1).max(1000), expectedAnswer: text(4000).min(1), rubric: text(4000).default(''), ...tag }),
  z.object({
    type: z.literal('multiple_choice'),
    prompt: text(4000).min(1),
    marks: z.number().int().min(1).max(1000),
    options: z.array(text(300).min(1)).min(2).max(6).refine((o) => new Set(o.map((x) => x.toLowerCase())).size === o.length, { error: 'Options must differ' }),
    correctIndex: z.number().int().min(0).max(5),
    ...tag,
  }).refine((q) => q.correctIndex < q.options.length, { error: 'The correct option must be one of the options', path: ['correctIndex'] }),
  z.object({
    type: z.literal('matching'),
    prompt: text(4000).min(1),
    marks: z.number().int().min(1).max(1000),
    pairs: z
      .array(z.object({ left: text(200).min(1), right: text(200).min(1) }))
      .min(2)
      .max(8)
      .refine((p) => new Set(p.map((x) => x.left.toLowerCase())).size === p.length && new Set(p.map((x) => x.right.toLowerCase())).size === p.length, { error: 'Each side must have different items' }),
    ...tag,
  }),
]);
export type QuestionInput = z.output<typeof questionInput>;

export const createExamBody = z.object({
  title: text(160).min(2),
  description: text(2000).default(''),
  totalMarks: z.number().int().min(1).max(1000),
  language: lang.optional(),
  courseId: z.uuid().nullable().default(null),
  lessonId: z.uuid().nullable().default(null),
  dueAt: z.coerce.date().nullable().default(null),
});
export const updateExamBody = z.object({
  title: text(160).min(2).optional(),
  description: text(2000).optional(),
  totalMarks: z.number().int().min(1).max(1000).optional(),
  language: lang.optional(),
  courseId: z.uuid().nullable().optional(),
  lessonId: z.uuid().nullable().optional(),
  dueAt: z.coerce.date().nullable().optional(),
  timeLimitMinutes: z.number().int().min(1).max(600).nullable().optional(),
  maxAttempts: z.number().int().min(1).max(20).optional(),
  recipients: z.array(z.uuid()).max(500).optional(),
});
export const generateBody = z
  .object({
    instruction: text(2000).min(3),
    count: z.number().int().min(1).max(20).default(5),
    types: z.array(z.enum(QUESTION_TYPES)).min(1).max(3).default(['multiple_choice', 'free_text']),
    /** Write this many, then keep `count` of them picked at random. */
    pool: z.number().int().min(1).max(30).optional(),
    /** The course's reference documents to ground the questions in (RAG). */
    documentIds: z.array(z.uuid()).max(5).default([]),
  })
  .refine((b) => b.pool === undefined || b.pool >= b.count, { path: ['pool'], error: 'The pool must hold at least the number of questions kept' });
export const orderBody = z.object({ ids: z.array(z.uuid()).min(1).max(MAX_QUESTIONS) });
export const answerBody = z.object({ answer: z.union([z.string().max(8000), z.array(z.number().int().min(-1).max(7)).max(8)]).nullable() }); // matching: -1 = left not matched yet
export const overrideBody = z.object({ marks: z.number().min(0).max(1000), feedback: text(2000).optional(), reason: text(500).default('') });

/** What the model returns: questions in the same shapes the teacher enters. */
export const generatedQuestions = z.object({
  questions: z
    .array(
      z.object({
        type: z.enum(QUESTION_TYPES),
        prompt: z.string().min(1).max(4000),
        marks: z.number().int().min(1).max(1000),
        options: z.array(z.string().min(1).max(300)).max(6).nullable().default(null),
        correctIndex: z.number().int().min(0).max(5).nullable().default(null),
        pairs: z.array(z.object({ left: z.string().min(1).max(200), right: z.string().min(1).max(200) })).max(8).nullable().default(null),
        expectedAnswer: z.string().max(4000).nullable().default(null),
        rubric: z.string().max(4000).nullable().default(null),
        topic: z.string().max(120).default(''),
      }),
    )
    .min(1)
    .max(30),
});
export const gradeOutput = z.object({ marks: z.number().min(0), feedback: z.string().min(1).max(1200) });

/* ───── Responses ───── */

const option = z.object({ id: z.string(), text: z.string() });
const status = z.enum(['draft', 'published']);
const attemptStatus = z.enum(['in_progress', 'grading', 'graded']);

export const teacherQuestion = z.object({
  id: z.uuid(),
  position: z.number().int(),
  type: z.enum(QUESTION_TYPES),
  prompt: z.string(),
  marks: z.number().int(),
  options: z.array(option).nullable(),
  correctOptionId: z.string().nullable(),
  pairs: z.array(z.object({ left: z.string(), right: z.string() })).nullable(),
  expectedAnswer: z.string().nullable(),
  rubric: z.string().nullable(),
  lessonId: z.uuid().nullable(),
  topic: z.string(),
  source: z.enum(['manual', 'ai']),
});

export const examView = z.object({
  id: z.uuid(),
  title: z.string(),
  description: z.string(),
  language: lang,
  totalMarks: z.number().int(),
  marksUsed: z.number().int(),
  status,
  course: z.object({ id: z.uuid(), title: z.string() }).nullable(),
  lesson: z.object({ id: z.uuid(), title: z.string() }).nullable(),
  dueAt: z.date().nullable(),
  timeLimitMinutes: z.number().int().nullable(),
  maxAttempts: z.number().int(),
  recipients: z.array(z.object({ id: z.uuid(), displayName: z.string() })),
  generating: z.boolean(),
  lastError: z.string().nullable(),
  /** Admin exams are library templates; organizations clone them. */
  template: z.boolean(),
  attempts: z.number().int(),
  questions: z.array(teacherQuestion),
  publishedAt: z.date().nullable(),
  createdAt: z.date(),
});

export const examListItem = z.object({
  id: z.uuid(),
  title: z.string(),
  status,
  courseTitle: z.string().nullable(),
  lessonId: z.uuid().nullable(),
  totalMarks: z.number().int(),
  questions: z.number().int(),
  dueAt: z.date().nullable(),
  students: z.number().int(),
  graded: z.number().int(),
  needsReview: z.number().int(),
  avgPercent: z.number().int().nullable(),
  createdAt: z.date(),
});

export const optionsView = z.object({
  courses: z.array(z.object({ id: z.uuid(), title: z.string(), language: lang, lessons: z.array(z.object({ id: z.uuid(), title: z.string() })), learners: z.array(z.object({ id: z.uuid(), displayName: z.string() })) })),
});

/** What a learner sees: no keys until results allow it. Matching rights come in the stored shuffled order. */
const learnerQuestion = z.object({
  id: z.uuid(),
  position: z.number().int(),
  type: z.enum(QUESTION_TYPES),
  prompt: z.string(),
  marks: z.number().int(),
  options: z.array(option).nullable(),
  lefts: z.array(z.string()).nullable(),
  rights: z.array(z.string()).nullable(),
});
export const attemptView = z.object({
  id: z.uuid(),
  exam: z.object({ id: z.uuid(), title: z.string(), language: lang, totalMarks: z.number().int(), maxAttempts: z.number().int(), timeLimitMinutes: z.number().int().nullable() }),
  number: z.number().int(),
  status: attemptStatus,
  startedAt: z.date(),
  endsAt: z.date().nullable(),
  submittedAt: z.date().nullable(),
  score: z.number().nullable(),
  /** AI marks not yet confirmed by the teacher. */
  provisional: z.boolean(),
  questions: z.array(
    learnerQuestion.extend({
      answer: z.union([z.string(), z.array(z.number())]).nullable(),
      awarded: z.number().nullable(),
      feedback: z.string(),
      // Only once no attempts are left (or the exam closed): the key, to learn from.
      correctOptionId: z.string().nullable(),
      correctRights: z.array(z.number()).nullable(),
      expectedAnswer: z.string().nullable(),
    }),
  ),
});
export const previewView = z.object({ exam: attemptView.shape.exam, questions: z.array(learnerQuestion) });

export const myExam = z.object({
  id: z.uuid(),
  title: z.string(),
  courseTitle: z.string().nullable(),
  lessonId: z.uuid().nullable(),
  totalMarks: z.number().int(),
  questions: z.number().int(),
  dueAt: z.date().nullable(),
  timeLimitMinutes: z.number().int().nullable(),
  maxAttempts: z.number().int(),
  attemptsUsed: z.number().int(),
  open: z.boolean(),
  inProgressId: z.uuid().nullable(),
  latestId: z.uuid().nullable(),
  best: z.number().nullable(),
  provisional: z.boolean(),
});

const weakness = z.object({ key: z.string(), label: z.string(), accuracy: z.number().int(), answers: z.number().int() });
export const resultsView = z.object({
  students: z.array(
    z.object({
      studentId: z.uuid(),
      displayName: z.string(),
      attempts: z.array(z.object({ id: z.uuid(), number: z.number().int(), status: attemptStatus, score: z.number().nullable(), needsReview: z.boolean(), submittedAt: z.date().nullable() })),
      best: z.number().nullable(),
      firstAttempt: z.number().nullable(),
      weakest: z.array(weakness),
    }),
  ),
  questions: z.array(z.object({ id: z.uuid(), position: z.number().int(), prompt: z.string(), marks: z.number().int(), answered: z.number().int(), firstAttemptAccuracy: z.number().int().nullable(), avgMarks: z.number().nullable() })),
  weakLessons: z.array(weakness),
  weakTopics: z.array(weakness),
});

export const reviewView = z.object({
  attempt: z.object({ id: z.uuid(), number: z.number().int(), status: attemptStatus, score: z.number().nullable(), maxScore: z.number().int(), needsReview: z.boolean(), student: z.object({ id: z.uuid(), displayName: z.string() }), submittedAt: z.date().nullable() }),
  answers: z.array(
    z.object({
      question: teacherQuestion.extend({ rights: z.array(z.string()).nullable() }),
      answer: z.union([z.string(), z.array(z.number())]).nullable(),
      marks: z.number().nullable(),
      aiMarks: z.number().nullable(),
      gradedBy: z.enum(['auto', 'ai', 'teacher']).nullable(),
      feedback: z.string(),
    }),
  ),
});

export const templateItem = z.object({ id: z.uuid(), title: z.string(), language: lang, totalMarks: z.number().int(), questions: z.number().int(), owner: z.string(), publishedAt: z.date().nullable() });
