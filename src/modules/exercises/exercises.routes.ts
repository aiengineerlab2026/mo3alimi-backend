import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireUser } from '../../shared/http/access.js';
import type { ExercisesService } from './exercises.service.js';

const teacher = { access: { roles: ['teacher', 'admin', 'organization'] as const } };
const anyone = { access: { roles: ['admin', 'teacher', 'student', 'organization'] as const } };
const tags = ['exercises'];
const idParam = z.object({ id: z.uuid() });
const qType = z.enum(['multiple_choice', 'true_false', 'short_answer', 'essay', 'matching']);
const kind = z.enum(['practice', 'improvement']);
const rating = z.enum(['excellent', 'very_good', 'good', 'fair']);
const option = z.object({ id: z.string(), text: z.string() });
const status = z.enum(['generating', 'draft', 'assigned', 'failed']);
const progressStatus = z.enum(['assigned', 'in_progress', 'completed']);

// Teacher views carry the answer keys; they are never used for learners.
const teacherView = z.object({
  id: z.uuid(),
  courseId: z.uuid(),
  courseTitle: z.string(),
  language: z.enum(['ar', 'en']),
  kind,
  lesson: z.object({ id: z.uuid(), title: z.string() }).nullable(),
  title: z.string(),
  description: z.string(),
  focus: z.string(),
  status,
  lastError: z.string().nullable(),
  mine: z.boolean(),
  ownerName: z.string().nullable(),
  recipients: z.array(z.object({ id: z.uuid(), displayName: z.string() })),
  questions: z.array(
    z.object({
      position: z.number().int(),
      type: qType,
      prompt: z.string(),
      options: z.array(option).nullable(),
      correctOptionId: z.string().nullable(),
      pairs: z.array(z.object({ left: z.string(), right: z.string() })).nullable(),
      expectedAnswer: z.string().nullable(),
      rubric: z.string().nullable(),
      hint: z.string().nullable(),
      objective: z.string(),
    }),
  ),
  objectives: z.array(z.object({ objective: z.string(), answers: z.number().int(), firstTry: z.number().int().nullable(), eventual: z.number().int().nullable() })),
  assignments: z.array(
    z.object({
      id: z.uuid(),
      studentId: z.uuid(),
      displayName: z.string(),
      status: progressStatus,
      answered: z.number().int(),
      score: z.number().nullable(),
      firstScore: z.number().nullable(),
      before: z.object({ rating: z.string().nullable(), firstTry: z.number().nullable() }).nullable(),
      improved: z.boolean().nullable(),
      updatedAt: z.date(),
      answers: z.array(z.object({ position: z.number().int(), answer: z.string().nullable(), skipped: z.boolean(), score: z.number(), attempts: z.number().int(), firstCorrect: z.boolean(), feedback: z.string(), aiJudged: z.boolean() })),
    }),
  ),
  assignedAt: z.date().nullable(),
  createdAt: z.date(),
});
// Learner view: no answer key except the right choice of questions already answered; no rubric, no expected answers.
const publicQuestion = z.object({ position: z.number().int(), type: qType, prompt: z.string(), options: z.array(option).nullable(), lefts: z.array(z.string()).nullable(), rights: z.array(z.string()).nullable() });
const learnerView = z.object({
  id: z.uuid(),
  title: z.string(),
  courseTitle: z.string(),
  language: z.enum(['ar', 'en']),
  lessonId: z.uuid().nullable(),
  voice: z.enum(['gemini', 'browser']),
  status: progressStatus,
  total: z.number().int(),
  currentIndex: z.number().int(),
  score: z.number().nullable(),
  firstScore: z.number().nullable(),
  answered: z.array(
    publicQuestion.extend({
      answer: z.string().nullable(),
      matches: z.array(z.number()).nullable(),
      skipped: z.boolean(),
      score: z.number(),
      attempts: z.number().int(),
      firstCorrect: z.boolean(),
      feedback: z.string(),
      correctOptionId: z.string().nullable(),
      correctRights: z.array(z.number()).nullable(),
    }),
  ),
  current: publicQuestion.extend({ intro: z.string().nullable(), tries: z.number().int(), triesLeft: z.number().int(), hint: z.string().nullable() }).nullable(),
});

export const exercisesRoutes: FastifyPluginAsyncZod<{ exercises: ExercisesService }> = async (app, { exercises }) => {
  /* teachers */
  app.get(
    '/exercises/recipients',
    { config: teacher, schema: { tags, response: { 200: z.object({ courses: z.array(z.object({ courseId: z.uuid(), title: z.string(), learners: z.array(z.object({ id: z.uuid(), displayName: z.string() })) })) }) } } },
    (req) => exercises.recipients(requireUser(req)),
  );
  app.get(
    '/exercises',
    {
      config: teacher,
      schema: {
        tags,
        response: { 200: z.object({ items: z.array(z.object({ id: z.uuid(), title: z.string(), courseTitle: z.string(), kind, status, learners: z.number().int(), people: z.array(z.object({ id: z.uuid(), displayName: z.string() })).max(5), mine: z.boolean(), ownerName: z.string().nullable(), started: z.number().int(), completed: z.number().int(), questions: z.number().int(), answered: z.number().int(), avgScore: z.number().nullable(), createdAt: z.date() })) }) },
      },
    },
    (req) => exercises.list(requireUser(req)),
  );
  app.post(
    '/exercises',
    {
      config: { ...teacher, rateLimit: { max: 10, timeWindow: '1 minute' } },
      schema: {
        tags,
        body: z.object({ courseId: z.uuid(), description: z.string().trim().min(10).max(4000), focus: z.string().trim().max(2000).default(''), studentIds: z.array(z.uuid()).min(1).max(200) }),
        response: { 202: teacherView },
      },
    },
    async (req, reply) => reply.code(202).send(await exercises.create(requireUser(req), req.body)),
  );
  app.get(
    '/exercises/recommendations',
    {
      config: teacher,
      schema: {
        tags,
        querystring: z.object({ studentId: z.uuid().optional() }),
        response: {
          200: z.object({
            items: z.array(z.object({ studentId: z.uuid(), displayName: z.string(), courseId: z.uuid(), courseTitle: z.string(), lessonId: z.uuid(), lessonTitle: z.string(), position: z.number().int(), rating, exerciseId: z.uuid().nullable(), again: z.boolean() })),
          }),
        },
      },
    },
    async (req) => ({ items: await exercises.recommendations(requireUser(req), req.query.studentId ? [req.query.studentId] : undefined) }),
  );
  app.post(
    '/exercises/improvement',
    { config: { ...teacher, rateLimit: { max: 10, timeWindow: '1 minute' } }, schema: { tags, body: z.object({ studentId: z.uuid(), lessonId: z.uuid() }), response: { 202: teacherView } } },
    async (req, reply) => reply.code(202).send(await exercises.improve(requireUser(req), req.body)),
  );
  app.get('/exercises/:id', { config: teacher, schema: { tags, params: idParam, response: { 200: teacherView } } }, (req) => exercises.get(requireUser(req), req.params.id));
  app.post(
    '/exercises/:id/revise',
    { config: { ...teacher, rateLimit: { max: 10, timeWindow: '1 minute' } }, schema: { tags, params: idParam, body: z.object({ instruction: z.string().trim().min(2).max(2000) }), response: { 202: teacherView } } },
    async (req, reply) => reply.code(202).send(await exercises.revise(requireUser(req), req.params.id, req.body.instruction)),
  );
  app.post('/exercises/:id/assign', { config: teacher, schema: { tags, params: idParam, response: { 200: teacherView } } }, (req) => exercises.assign(requireUser(req), req.params.id));
  app.delete('/exercises/:id', { config: teacher, schema: { tags, params: idParam } }, async (req, reply) => {
    await exercises.remove(requireUser(req), req.params.id);
    return reply.code(204).send();
  });

  /* learners */
  app.get(
    '/me/exercises',
    {
      config: anyone,
      schema: {
        tags,
        response: { 200: z.object({ items: z.array(z.object({ id: z.uuid(), title: z.string(), courseTitle: z.string(), status: progressStatus, currentIndex: z.number().int(), total: z.number().int(), score: z.number().nullable(), createdAt: z.date() })) }) },
      },
    },
    (req) => exercises.mine(requireUser(req)),
  );
  app.post('/exercise-assignments/:id/open', { config: anyone, schema: { tags, params: idParam, response: { 200: learnerView } } }, (req) => exercises.open(requireUser(req), req.params.id));
  app.post(
    '/exercise-assignments/:id/answers',
    {
      config: { ...anyone, rateLimit: { max: 30, timeWindow: '1 minute' } },
      schema: { tags, params: idParam, body: z.object({ position: z.number().int().min(0).max(50), answer: z.string().max(4000).optional(), matches: z.array(z.number().int().min(-1).max(7)).max(8).optional(), skip: z.boolean().optional() }), response: { 200: learnerView } },
    },
    (req) => exercises.answer(requireUser(req), req.params.id, req.body),
  );
  app.post(
    '/exercise-assignments/:id/ask',
    {
      config: { ...anyone, rateLimit: { max: 20, timeWindow: '1 minute' } },
      schema: { tags, params: idParam, body: z.object({ position: z.number().int().min(0).max(50), text: z.string().trim().min(1).max(1000) }), response: { 200: z.object({ reply: z.string() }) } },
    },
    (req) => exercises.ask(requireUser(req), req.params.id, req.body),
  );
};
