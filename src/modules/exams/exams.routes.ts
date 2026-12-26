import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireUser } from '../../shared/http/access.js';
import {
  answerBody,
  attemptView,
  createExamBody,
  examListItem,
  examView,
  generateBody,
  myExam,
  optionsView,
  orderBody,
  overrideBody,
  previewView,
  questionInput,
  resultsView,
  reviewView,
  templateItem,
  updateExamBody,
} from './exams.schemas.js';
import type { ExamsService } from './exams.service.js';

// Authoring: teachers, organizations and admins; ownership is checked per exam in the service (not owned ⇒ 404).
const author = { access: { roles: ['teacher', 'admin', 'organization'] as const } };
const anyone = { access: { roles: ['admin', 'teacher', 'student', 'organization'] as const } };
const tags = ['exams'];
const idParam = z.object({ id: z.uuid() });
const questionParam = z.object({ id: z.uuid(), questionId: z.uuid() });
const noContent = { 204: z.null() };

export const examsRoutes: FastifyPluginAsyncZod<{ exams: ExamsService }> = async (app, { exams }) => {
  /* authors */
  app.get('/exams', { config: author, schema: { tags, response: { 200: z.object({ items: z.array(examListItem) }) } } }, (req) => exams.list(requireUser(req)));
  app.get('/exams/options', { config: author, schema: { tags, response: { 200: optionsView } } }, (req) => exams.options(requireUser(req)));
  app.get('/exams/templates', { config: { access: { roles: ['organization', 'admin'] as const } }, schema: { tags, response: { 200: z.object({ items: z.array(templateItem) }) } } }, () => exams.templates());
  app.post('/exams', { config: author, schema: { tags, body: createExamBody, response: { 201: examView } } }, async (req, reply) => reply.code(201).send(await exams.create(requireUser(req), req.body)));
  app.get('/exams/:id', { config: author, schema: { tags, params: idParam, response: { 200: examView } } }, (req) => exams.get(requireUser(req), req.params.id));
  app.patch('/exams/:id', { config: author, schema: { tags, params: idParam, body: updateExamBody, response: { 200: examView } } }, (req) => exams.update(requireUser(req), req.params.id, req.body));
  app.delete('/exams/:id', { config: author, schema: { tags, params: idParam, response: noContent } }, async (req, reply) => {
    await exams.remove(requireUser(req), req.params.id);
    return reply.code(204).send(null);
  });
  app.post('/exams/:id/questions', { config: author, schema: { tags, params: idParam, body: questionInput, response: { 201: examView } } }, async (req, reply) =>
    reply.code(201).send(await exams.addQuestion(requireUser(req), req.params.id, req.body)),
  );
  app.put('/exams/:id/questions/:questionId', { config: author, schema: { tags, params: questionParam, body: questionInput, response: { 200: examView } } }, (req) =>
    exams.updateQuestion(requireUser(req), req.params.id, req.params.questionId, req.body),
  );
  app.delete('/exams/:id/questions/:questionId', { config: author, schema: { tags, params: questionParam, response: { 200: examView } } }, (req) => exams.removeQuestion(requireUser(req), req.params.id, req.params.questionId));
  app.put('/exams/:id/order', { config: author, schema: { tags, params: idParam, body: orderBody, response: { 200: examView } } }, (req) => exams.reorder(requireUser(req), req.params.id, req.body.ids));
  app.post(
    '/exams/:id/generate',
    { config: { ...author, rateLimit: { max: 10, timeWindow: '1 minute' } }, schema: { tags, params: idParam, body: generateBody, response: { 202: examView } } },
    async (req, reply) => reply.code(202).send(await exams.generate(requireUser(req), req.params.id, req.body)),
  );
  app.post('/exams/:id/publish', { config: author, schema: { tags, params: idParam, response: { 200: examView } } }, (req) => exams.publish(requireUser(req), req.params.id));
  app.post('/exams/:id/unpublish', { config: author, schema: { tags, params: idParam, response: { 200: examView } } }, (req) => exams.unpublish(requireUser(req), req.params.id));
  app.get('/exams/:id/preview', { config: author, schema: { tags, params: idParam, response: { 200: previewView } } }, (req) => exams.preview(requireUser(req), req.params.id));
  app.get('/exams/:id/results', { config: author, schema: { tags, params: idParam, response: { 200: resultsView } } }, (req) => exams.results(requireUser(req), req.params.id));
  app.post('/exams/:id/duplicate', { config: { access: { roles: ['organization'] as const } }, schema: { tags, params: idParam, response: { 201: examView } } }, async (req, reply) =>
    reply.code(201).send(await exams.duplicate(requireUser(req), req.params.id)),
  );
  app.get('/exam-attempts/:id/review', { config: author, schema: { tags, params: idParam, response: { 200: reviewView } } }, (req) => exams.review(requireUser(req), req.params.id));
  app.put('/exam-attempts/:id/grades/:questionId', { config: author, schema: { tags, params: questionParam, body: overrideBody, response: { 200: reviewView } } }, (req) =>
    exams.override(requireUser(req), req.params.id, req.params.questionId, req.body),
  );
  app.post('/exam-attempts/:id/confirm', { config: author, schema: { tags, params: idParam, response: { 200: reviewView } } }, (req) => exams.confirm(requireUser(req), req.params.id));

  /* learners */
  app.get('/me/exams', { config: anyone, schema: { tags, response: { 200: z.object({ items: z.array(myExam) }) } } }, (req) => exams.mine(requireUser(req)));
  app.post('/exams/:id/attempts', { config: { ...anyone, rateLimit: { max: 20, timeWindow: '1 minute' } }, schema: { tags, params: idParam, response: { 200: attemptView } } }, (req) => exams.start(requireUser(req), req.params.id));
  app.get('/exam-attempts/:id', { config: anyone, schema: { tags, params: idParam, response: { 200: attemptView } } }, (req) => exams.attempt(requireUser(req), req.params.id));
  app.put('/exam-attempts/:id/answers/:questionId', { config: { ...anyone, rateLimit: { max: 120, timeWindow: '1 minute' } }, schema: { tags, params: questionParam, body: answerBody, response: { 200: attemptView } } }, (req) =>
    exams.saveAnswer(requireUser(req), req.params.id, req.params.questionId, req.body),
  );
  app.post('/exam-attempts/:id/submit', { config: { ...anyone, rateLimit: { max: 20, timeWindow: '1 minute' } }, schema: { tags, params: idParam, response: { 200: attemptView } } }, (req) => exams.submit(requireUser(req), req.params.id));
};
