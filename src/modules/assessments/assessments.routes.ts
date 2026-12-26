import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireUser } from '../../shared/http/access.js';
import { assessmentView, createAssessmentBody, createQuestionBody, generateAssessmentBody, teacherQuestionView, updateAssessmentBody, updateQuestionBody } from './assessments.schemas.js';
import type { AssessmentsService } from './assessments.service.js';

// Assessment authoring is teacher-only; ownership is enforced per resource in the service (not owned ⇒ 404).
const teacher = { access: { roles: ['teacher', 'admin', 'organization'] as const } };
const idParam = z.object({ id: z.uuid() });
const tags = ['assessments'];
const list = z.object({ items: z.array(assessmentView) });

export const assessmentsRoutes: FastifyPluginAsyncZod<{ assessments: AssessmentsService }> = async (app, { assessments }) => {
  app.get('/courses/:id/assessments', { config: teacher, schema: { tags, params: idParam, response: { 200: list } } }, async (req) => ({ items: await assessments.listForCourse(requireUser(req), req.params.id) }));
  app.get('/lessons/:id/assessments', { config: teacher, schema: { tags, params: idParam, response: { 200: list } } }, async (req) => ({ items: await assessments.listForLesson(requireUser(req), req.params.id) }));
  app.post('/lessons/:id/assessments', { config: teacher, schema: { tags, params: idParam, body: createAssessmentBody, response: { 201: assessmentView } } }, async (req, reply) =>
    reply.code(201).send(await assessments.create(requireUser(req), req.params.id, req.body)),
  );
  app.post(
    '/lessons/:id/assessments/generate',
    {
      config: { ...teacher, rateLimit: { max: 10, timeWindow: '1 minute' } },
      schema: { tags, params: idParam, headers: z.object({ 'idempotency-key': z.string().regex(/^[A-Za-z0-9_-]{8,100}$/).optional() }), body: generateAssessmentBody, response: { 202: assessmentView } },
    },
    async (req, reply) => reply.code(202).send(await assessments.requestGeneration(requireUser(req), req.params.id, req.body, req.headers['idempotency-key'])),
  );
  app.get('/assessments/:id', { config: teacher, schema: { tags, params: idParam, response: { 200: z.object({ assessment: assessmentView, questions: z.array(teacherQuestionView) }) } } }, (req) =>
    assessments.get(requireUser(req), req.params.id),
  );
  app.patch('/assessments/:id', { config: teacher, schema: { tags, params: idParam, body: updateAssessmentBody, response: { 200: assessmentView } } }, (req) => assessments.update(requireUser(req), req.params.id, req.body));
  app.delete('/assessments/:id', { config: teacher, schema: { tags, params: idParam } }, async (req, reply) => {
    await assessments.remove(requireUser(req), req.params.id);
    return reply.code(204).send();
  });
  app.post('/assessments/:id/questions', { config: teacher, schema: { tags, params: idParam, body: createQuestionBody, response: { 201: teacherQuestionView } } }, async (req, reply) =>
    reply.code(201).send(await assessments.addQuestion(requireUser(req), req.params.id, req.body)),
  );
  app.patch('/assessment-questions/:id', { config: teacher, schema: { tags, params: idParam, body: updateQuestionBody, response: { 200: teacherQuestionView } } }, (req) =>
    assessments.updateQuestion(requireUser(req), req.params.id, req.body),
  );
  app.delete('/assessment-questions/:id', { config: teacher, schema: { tags, params: idParam } }, async (req, reply) => {
    await assessments.removeQuestion(requireUser(req), req.params.id);
    return reply.code(204).send();
  });
};
