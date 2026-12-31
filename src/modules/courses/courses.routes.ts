import { builderBody, courseBuilderView, lessonBuilderView } from './builder-assistant.js';
import { lessonAssistantBody, lessonAssistantView } from './lesson-assistant.js';
import type { FastifyReply } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireUser } from '../../shared/http/access.js';
import {
  courseImageView,
  courseCardStats,
  courseView,
  createCourseBody,
  recommendAudienceBody,
  createPartBody,
  createLessonBody,
  lessonAssistBody,
  lessonAssistView,
  documentView,
  jobView,
  putReferencesBody,
  reorderBody,
  lessonView,
  teacherPartView,
  updateCourseBody,
  updatePartBody,
  updateLessonBody,
  lessonNotesBody,
  partImageBody,
  partImageView,
  lessonNotesView,
  putDraftBody,
  lessonDraftView,
  partIndexParams,
  writePartBody,
  tutorAdaptation,
  tutorBody,
  tutorFeedback,
} from './courses.schemas.js';
import { putDiagramBody, lessonDiagramSchema } from './diagrams.js';
import { COURSE_IMAGE_SLOTS, type CoursesService } from './courses.service.js';
import { audienceRecommendation, audienceSettings } from './audience.js';
import { DOC_KINDS, MAX_COURSE_IMAGE_BYTES, MAX_UPLOAD_BYTES } from './references.js';

// Course authoring is teacher-only; ownership is enforced per resource in the service (not owned ⇒ 404).
const teacher = { access: { roles: ['teacher', 'admin', 'organization'] as const } };
// Reads a course's members also need while learning; the service allows only the owner and members (else 404).
const learner = { access: { roles: ['admin', 'teacher', 'student', 'organization'] as const } };
const idParam = z.object({ id: z.uuid() });
const tags = ['courses'];
// courseAudience: what the lesson inherits, so the editor can show it next to the overrides.
const lessonDetail = z.object({
  lesson: lessonView,
  parts: z.array(teacherPartView),
  draft: lessonDraftView.nullable(),
  diagrams: z.array(lessonDiagramSchema).default([]),
  courseAudience: audienceSettings,
  // Set on GET: false for an assigned teacher (read-only).
  canEdit: z.boolean().optional(),
});
const diagramParams = z.object({ id: z.uuid(), diagramId: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/) });
// Never carries expected answers or rubrics: safe to reuse for student sessions.
const tutorTurnView = z.discriminatedUnion('task', [tutorAdaptation.extend({ task: z.literal('adapt') }), tutorFeedback.extend({ task: z.literal('feedback') })]);
const courseUpdateView = courseView.extend({ affectedLessons: z.array(z.object({ id: z.uuid(), title: z.string() })) });
const audienceRecommendationView = audienceRecommendation.extend({ language: z.enum(['ar', 'en']).nullable() });

export const coursesRoutes: FastifyPluginAsyncZod<{ courses: CoursesService }> = async (app, { courses }) => {
  /* courses */
  app.get(
    '/courses',
    {
      config: teacher,
      schema: {
        tags,
        querystring: z.object({ limit: z.coerce.number().int().min(1).max(50).default(20), cursor: z.string().max(200).optional() }),
        response: { 200: z.object({ items: z.array(courseView.extend(courseCardStats.shape)), nextCursor: z.string().nullable() }) },
      },
    },
    (req) => courses.listCourses(requireUser(req), req.query.limit, req.query.cursor),
  );
  const courseDetail = z.object({ course: courseView, lessons: z.array(lessonView) });
  app.get(
    '/courses/:id/certificate-stats',
    { config: teacher, schema: { tags, params: idParam, response: { 200: z.object({ issued: z.number().int(), learning: z.number().int(), teacher: z.string() }) } } },
    (req) => courses.certificateStats(requireUser(req), req.params.id),
  );
  app.post('/courses/:id/save', { config: teacher, schema: { tags, params: idParam, response: { 200: courseDetail } } }, (req) => courses.saveCourse(requireUser(req), req.params.id, req.ip));
  app.post(
    '/courses/:id/publish',
    { config: teacher, schema: { tags, params: idParam, body: z.object({ published: z.boolean() }), response: { 200: courseDetail } } },
    (req) => courses.publishCourse(requireUser(req), req.params.id, req.body.published, req.ip),
  );
  app.post('/courses', { config: teacher, schema: { tags, body: createCourseBody, response: { 201: courseView } } }, async (req, reply) =>
    reply.code(201).send(await courses.createCourse(requireUser(req), req.body)),
  );
  app.get(
    '/courses/:id',
    { config: teacher, schema: { tags, params: idParam, response: { 200: z.object({ course: courseView, lessons: z.array(lessonView) }) } } },
    (req) => courses.getCourse(requireUser(req), req.params.id),
  );
  // Course and lesson creation from the chat: AI calls, so a tighter limit. They create nothing themselves.
  app.post(
    '/courses/builder',
    { config: { ...teacher, rateLimit: { max: 20, timeWindow: '1 minute' } }, schema: { tags, body: builderBody, response: { 200: courseBuilderView } } },
    (req) => courses.courseBuilder(requireUser(req), req.body),
  );
  app.post(
    '/courses/:id/lesson-builder',
    { config: { ...teacher, rateLimit: { max: 20, timeWindow: '1 minute' } }, schema: { tags, params: idParam, body: builderBody, response: { 200: lessonBuilderView } } },
    (req) => courses.lessonBuilder(requireUser(req), req.params.id, req.body),
  );
  // Before a course exists, so not under /courses/:id. AI call: tighter limit than the global one.
  app.post(
    '/courses/audience-recommendation',
    { config: { ...teacher, rateLimit: { max: 20, timeWindow: '1 minute' } }, schema: { tags, body: recommendAudienceBody, response: { 200: audienceRecommendationView } } },
    (req) => courses.recommendAudience(requireUser(req), req.body),
  );
  app.patch('/courses/:id', { config: teacher, schema: { tags, params: idParam, body: updateCourseBody, response: { 200: courseUpdateView } } }, (req) =>
    courses.updateCourse(requireUser(req), req.params.id, req.body),
  );
  // The creator, or an admin (any course).
  app.delete('/courses/:id', { config: { access: { roles: ['teacher', 'admin', 'organization'] as const } }, schema: { tags, params: idParam } }, async (req, reply) => {
    await courses.deleteCourse(requireUser(req), req.params.id);
    return reply.code(204).send();
  });

  /* course images (logo, banner) */
  const imageReply = (reply: FastifyReply, img: { mimeType: string; bytes: Buffer }) =>
    reply
      .header('content-type', img.mimeType)
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; sandbox")
      .header('cache-control', 'private, no-store')
      .send(img.bytes);
  const imageParams = z.object({ id: z.uuid(), slot: z.enum(COURSE_IMAGE_SLOTS) });
  app.get('/courses/:id/images/:slot', { config: learner, schema: { tags, params: imageParams } }, async (req, reply) => imageReply(reply, await courses.getImage(requireUser(req), req.params.id, req.params.slot)));
  app.put(
    '/courses/:id/images/:slot',
    {
      config: { ...teacher, rateLimit: { max: 20, timeWindow: '1 minute' } },
      bodyLimit: MAX_COURSE_IMAGE_BYTES,
      schema: { tags, params: imageParams, headers: z.object({ 'content-type': z.literal('application/octet-stream') }), body: z.instanceof(Buffer), response: { 200: courseImageView } },
    },
    (req) => courses.putImage(requireUser(req), req.params.id, req.params.slot, req.body),
  );
  // Before a course exists (new-course form "Suggest with AI"): returns the image, stores nothing. Costs an AI image call.
  app.post(
    '/courses/image-preview/:slot',
    { config: { ...teacher, rateLimit: { max: 6, timeWindow: '1 minute' } }, schema: { tags, params: z.object({ slot: z.enum(COURSE_IMAGE_SLOTS) }), body: recommendAudienceBody } },
    async (req, reply) => imageReply(reply, await courses.previewImage(requireUser(req), req.params.slot, req.body)),
  );
  app.post(
    '/courses/:id/images/:slot/generate',
    { config: { ...teacher, rateLimit: { max: 5, timeWindow: '1 minute' } }, schema: { tags, params: imageParams, response: { 200: courseImageView } } },
    (req) => courses.generateImage(requireUser(req), req.params.id, req.params.slot),
  );

  /* lessons */
  app.post(
    '/courses/:id/lesson-assist',
    { config: { ...teacher, rateLimit: { max: 10, timeWindow: '1 minute' } }, schema: { tags, params: idParam, body: lessonAssistBody, response: { 200: lessonAssistView } } },
    (req) => courses.assistLesson(requireUser(req), req.params.id, req.body),
  );
  app.post('/courses/:id/lessons', { config: teacher, schema: { tags, params: idParam, body: createLessonBody, response: { 201: lessonView } } }, async (req, reply) =>
    reply.code(201).send(await courses.createLesson(requireUser(req), req.params.id, req.body)),
  );
  app.put('/courses/:id/lessons/order', { config: teacher, schema: { tags, params: idParam, body: reorderBody } }, async (req, reply) => {
    await courses.reorderLessons(requireUser(req), req.params.id, req.body.ids);
    return reply.code(204).send();
  });
  app.get(
    '/lessons/:id',
    { config: teacher, schema: { tags, params: idParam, response: { 200: lessonDetail } } },
    (req) => courses.getLesson(requireUser(req), req.params.id),
  );
  app.patch('/lessons/:id', { config: teacher, schema: { tags, params: idParam, body: updateLessonBody, response: { 200: lessonView } } }, (req) =>
    courses.updateLesson(requireUser(req), req.params.id, req.body),
  );
  app.get('/lessons/:id/notes', { config: learner, schema: { tags, params: idParam, response: { 200: lessonNotesView } } }, (req) =>
    courses.getNotes(requireUser(req), req.params.id),
  );
  app.put(
    '/lessons/:id/notes',
    {
      config: { ...learner, rateLimit: { max: 30, timeWindow: '1 minute' } },
      bodyLimit: 2 * 1024 * 1024,
      schema: { tags, params: idParam, body: lessonNotesBody, response: { 200: lessonNotesView } },
    },
    (req) => courses.putNotes(requireUser(req), req.params.id, req.body),
  );
  app.delete('/lessons/:id', { config: teacher, schema: { tags, params: idParam } }, async (req, reply) => {
    await courses.deleteLesson(requireUser(req), req.params.id);
    return reply.code(204).send();
  });
  app.post('/lessons/:id/duplicate', { config: teacher, schema: { tags, params: idParam, response: { 201: lessonView } } }, async (req, reply) =>
    reply.code(201).send(await courses.duplicateLesson(requireUser(req), req.params.id)),
  );
  app.post(
    '/lessons/:id/generate',
    {
      config: { ...teacher, rateLimit: { max: 10, timeWindow: '1 minute' } },
      schema: { tags, params: idParam, headers: z.object({ 'idempotency-key': z.string().min(8).max(100).optional() }), response: { 202: jobView } },
    },
    async (req, reply) => reply.code(202).send(await courses.requestGeneration(requireUser(req), req.params.id, req.headers['idempotency-key'])),
  );
  // Live tutor turn (preview): one LLM call per adapted part or answered question, so a tighter limit.
  app.post(
    '/lessons/:id/tutor',
    { config: { ...teacher, rateLimit: { max: 30, timeWindow: '1 minute' } }, schema: { tags, params: idParam, body: tutorBody, response: { 200: tutorTurnView } } },
    (req) => courses.tutor(requireUser(req), req.params.id, req.body),
  );
  app.post(
    '/lessons/:id/approve',
    { config: teacher, schema: { tags, params: idParam, response: { 200: lessonDetail } } },
    (req) => courses.approveLesson(requireUser(req), req.params.id),
  );

  // Binary WAV body: Fastify sends Buffers as-is, so the response schema documents rather than serializes.
  app.post(
    '/lessons/:id/speech',
    {
      config: { ...learner, rateLimit: { max: 60, timeWindow: '1 minute' } },
      schema: { tags, params: idParam, body: z.object({ text: z.string().trim().min(1).max(1500) }), response: { 200: z.instanceof(Buffer).describe('audio/wav') } },
    },
    async (req, reply) => reply.type('audio/wav').header('cache-control', 'private, max-age=86400').send(await courses.speech(requireUser(req), req.params.id, req.body.text)),
  );

  // Costs an AI image call when the part has no image/page yet: rate limited, quota-checked in the AI gateway.
  app.post(
    '/lessons/:id/part-image',
    { config: { ...teacher, rateLimit: { max: 10, timeWindow: '1 minute' } }, schema: { tags, params: idParam, body: partImageBody, response: { 200: partImageView } } },
    (req) => courses.partImage(requireUser(req), req.params.id, req.body),
  );
  app.post('/lessons/:id/draft/accept', { config: teacher, schema: { tags, params: idParam, response: { 200: lessonDetail } } }, (req) =>
    courses.acceptDraft(requireUser(req), req.params.id),
  );
  app.put('/lessons/:id/draft', { config: teacher, schema: { tags, params: idParam, body: putDraftBody, response: { 200: lessonDetail } } }, (req) =>
    courses.updateDraft(requireUser(req), req.params.id, req.body),
  );
  app.post('/lessons/:id/draft/discard', { config: teacher, schema: { tags, params: idParam, response: { 200: lessonDetail } } }, (req) =>
    courses.discardDraft(requireUser(req), req.params.id),
  );

  app.patch(
    '/lessons/:id/diagrams/:diagramId',
    { config: teacher, schema: { tags, params: diagramParams, body: putDiagramBody, response: { 200: lessonDetail } } },
    (req) => courses.updateDiagram(requireUser(req), req.params.id, req.params.diagramId, req.body),
  );
  app.delete(
    '/lessons/:id/diagrams/:diagramId',
    { config: teacher, schema: { tags, params: diagramParams, response: { 200: lessonDetail } } },
    (req) => courses.deleteDiagram(requireUser(req), req.params.id, req.params.diagramId),
  );
  app.post(
    '/lessons/:id/parts/write',
    {
      config: { ...teacher, rateLimit: { max: 10, timeWindow: '1 minute' } },
      schema: { tags, params: idParam, body: writePartBody, response: { 201: teacherPartView } },
    },
    async (req, reply) => reply.code(201).send(await courses.writePart(requireUser(req), req.params.id, req.body)),
  );
  app.post(
    '/lessons/:id/assistant',
    {
      config: { ...teacher, rateLimit: { max: 20, timeWindow: '1 minute' } },
      schema: { tags, params: idParam, body: lessonAssistantBody, response: { 200: lessonAssistantView } },
    },
    (req) => courses.assistant(requireUser(req), req.params.id, req.body),
  );
  app.post(
    '/lessons/:id/parts/:index/regenerate',
    {
      config: { ...teacher, rateLimit: { max: 10, timeWindow: '1 minute' } },
      schema: { tags, params: partIndexParams, response: { 200: lessonDetail } },
    },
    (req) => courses.regeneratePart(requireUser(req), req.params.id, req.params.index),
  );
  // The teacher shows another of the part's ranked visuals: the part is rewritten around it.
  app.post(
    '/lessons/:id/parts/:index/visual',
    {
      config: { ...teacher, rateLimit: { max: 10, timeWindow: '1 minute' } },
      schema: { tags, params: partIndexParams, body: z.object({ documentId: z.uuid(), unit: z.number().int().min(1) }), response: { 200: lessonDetail } },
    },
    (req) => courses.regeneratePart(requireUser(req), req.params.id, req.params.index, req.body),
  );
  app.post(
    '/lessons/:id/diagrams/:diagramId/regenerate',
    {
      config: { ...teacher, rateLimit: { max: 10, timeWindow: '1 minute' } },
      schema: { tags, params: diagramParams, response: { 200: lessonDetail } },
    },
    (req) => courses.regenerateDiagram(requireUser(req), req.params.id, req.params.diagramId),
  );

  app.put(
    '/lessons/:id/references',
    { config: teacher, schema: { tags, params: idParam, body: putReferencesBody, response: { 200: lessonView } } },
    (req) => courses.setReferences(requireUser(req), req.params.id, req.body),
  );

  /* reference documents: the raw file is the body (no multipart); only this route raises the body limit */
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body);
  });
  app.get(
    '/courses/:id/documents',
    { config: teacher, schema: { tags, params: idParam, response: { 200: z.object({ items: z.array(documentView) }) } } },
    async (req) => ({ items: await courses.listDocuments(requireUser(req), req.params.id) }),
  );
  app.post(
    '/courses/:id/documents',
    {
      config: { ...teacher, rateLimit: { max: 30, timeWindow: '1 minute' } },
      bodyLimit: MAX_UPLOAD_BYTES,
      schema: {
        tags,
        params: idParam,
        headers: z.object({ 'content-type': z.literal('application/octet-stream'), 'x-file-name': z.string().min(1).max(600) }),
        body: z.instanceof(Buffer),
        response: { 202: documentView },
      },
    },
    async (req, reply) => reply.code(202).send(await courses.uploadDocument(requireUser(req), req.params.id, req.headers['x-file-name'], req.body)),
  );
  // One page/slide/image of a reference, for the material panel. Teacher-owned only (404 otherwise).
  const unitParams = z.object({ id: z.uuid(), unit: z.coerce.number().int().min(1).max(1000) });
  app.get(
    '/documents/:id/units/:unit',
    {
      config: learner,
      schema: {
        tags,
        params: unitParams,
        response: { 200: z.object({ kind: z.enum(DOC_KINDS), fileName: z.string(), label: z.string().nullable(), text: z.string(), image: z.boolean() }) },
      },
    },
    (req) => courses.unitView(requireUser(req), req.params.id, req.params.unit),
  );
  // Inline for <img>, but locked down: exact image type, nosniff and a sandboxing CSP.
  app.get(
    '/documents/:id/units/:unit/image',
    { config: { ...learner, rateLimit: { max: 120, timeWindow: '1 minute' } }, schema: { tags, params: unitParams, response: { 200: z.instanceof(Buffer).describe('image/png | image/jpeg | image/webp | image/gif') } } },
    async (req, reply) => {
      const f = await courses.unitImage(requireUser(req), req.params.id, req.params.unit);
      return reply
        .type(f.mimeType)
        .header('x-content-type-options', 'nosniff')
        .header('content-security-policy', "default-src 'none'; sandbox")
        .header('content-disposition', 'inline')
        .header('cache-control', 'private, max-age=3600')
        .send(f.bytes);
    },
  );
  app.delete('/documents/:id', { config: teacher, schema: { tags, params: idParam } }, async (req, reply) => {
    await courses.deleteDocument(requireUser(req), req.params.id);
    return reply.code(204).send();
  });

  /* parts */
  app.post('/lessons/:id/parts', { config: teacher, schema: { tags, params: idParam, body: createPartBody, response: { 201: teacherPartView } } }, async (req, reply) =>
    reply.code(201).send(await courses.createPart(requireUser(req), req.params.id, req.body)),
  );
  app.put('/lessons/:id/parts/order', { config: teacher, schema: { tags, params: idParam, body: reorderBody } }, async (req, reply) => {
    await courses.reorderParts(requireUser(req), req.params.id, req.body.ids);
    return reply.code(204).send();
  });
  app.patch('/parts/:id', { config: teacher, schema: { tags, params: idParam, body: updatePartBody, response: { 200: teacherPartView } } }, (req) =>
    courses.updatePart(requireUser(req), req.params.id, req.body),
  );
  app.delete('/parts/:id', { config: teacher, schema: { tags, params: idParam } }, async (req, reply) => {
    await courses.deletePart(requireUser(req), req.params.id);
    return reply.code(204).send();
  });
  app.post('/parts/:id/duplicate', { config: teacher, schema: { tags, params: idParam, response: { 201: teacherPartView } } }, async (req, reply) =>
    reply.code(201).send(await courses.duplicatePart(requireUser(req), req.params.id)),
  );

  /* jobs */
  app.get('/jobs/:id', { config: teacher, schema: { tags: ['jobs'], params: idParam, response: { 200: jobView } } }, (req) => courses.getJob(requireUser(req), req.params.id));
};
