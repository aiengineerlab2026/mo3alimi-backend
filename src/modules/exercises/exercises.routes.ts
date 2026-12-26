import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireUser } from '../../shared/http/access.js';
import type { ExercisesService } from './exercises.service.js';

const teacher = { access: { roles: ['teacher', 'admin', 'organization'] as const } };
const anyone = { access: { roles: ['admin', 'teacher', 'student', 'organization'] as const } };
const tags = ['exercises'];
const idParam = z.object({ id: z.uuid() });
const qType = z.enum(['multiple_choice', 'true_false', 'short_answer', 'essay']);
const option = z.object({ id: z.string(), text: z.string() });
const status = z.enum(['generating', 'draft', 'assigned', 'failed']);
const progressStatus = z.enum(['assigned', 'in_progress', 'completed']);

// Teacher views carry the answer keys; they are never used for learners.
const teacherView = z.object({
  id: z.uuid(),
  courseId: z.uuid(),
  courseTitle: z.string(),
  language: z.enum(['ar', 'en']),
  title: z.string(),
  description: z.string(),
  focus: z.string(),
  status,
  lastError: z.string().nullable(),
  recipients: z.array(z.object({ id: z.uuid(), displayName: z.string() })),
  questions: z.array(z.object({ position: z.number().int(), type: qType, prompt: z.string(), options: z.array(option).nullable(), correctOptionId: z.string().nullable(), expectedAnswer: z.string().nullable(), rubric: z.string().nullable() })),
  assignments: z.array(
    z.object({
      id: z.uuid(),
      studentId: z.uuid(),
      displayName: z.string(),
      status: progressStatus,
      answered: z.number().int(),
      score: z.number().nullable(),
      updatedAt: z.date(),
      answers: z.array(z.object({ position: z.number().int(), answer: z.string().nullable(), skipped: z.boolean(), score: z.number(), feedback: z.string(), aiJudged: z.boolean() })),
    }),
  ),
  assignedAt: z.date().nullable(),
  createdAt: z.date(),
});
// Learner view: no answer key except the right choice of questions already answered; no rubric, no expected answers.
const publicQuestion = z.object({ position: z.number().int(), type: qType, prompt: z.string(), options: z.array(option).nullable() });
const learnerView = z.object({
  id: z.uuid(),
  title: z.string(),
  courseTitle: z.string(),
  language: z.enum(['ar', 'en']),
  status: progressStatus,
  total: z.number().int(),
  currentIndex: z.number().int(),
  score: z.number().nullable(),
  answered: z.array(publicQuestion.extend({ answer: z.string().nullable(), skipped: z.boolean(), score: z.number(), feedback: z.string(), correctOptionId: z.string().nullable() })),
  current: publicQuestion.nullable(),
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
        response: { 200: z.object({ items: z.array(z.object({ id: z.uuid(), title: z.string(), courseTitle: z.string(), status, learners: z.number().int(), started: z.number().int(), completed: z.number().int(), avgScore: z.number().nullable(), createdAt: z.date() })) }) },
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
      schema: { tags, params: idParam, body: z.object({ position: z.number().int().min(0).max(50), answer: z.string().max(4000).optional(), skip: z.boolean().optional() }), response: { 200: learnerView } },
    },
    (req) => exercises.answer(requireUser(req), req.params.id, req.body),
  );
};
