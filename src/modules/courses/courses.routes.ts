import type { FastifyReply } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireUser } from '../../shared/http/access.js';
import {
  courseImageView,
  courseView,
  createCourseBody,
  recommendAudienceBody,
  createPartBody,
  createSectionBody,
  sectionAssistBody,
  sectionAssistView,
  documentView,
  jobView,
  putReferencesBody,
  reorderBody,
  sectionView,
  teacherPartView,
  updateCourseBody,
  updatePartBody,
  updateSectionBody,
  lessonNotesBody,
  partImageBody,
  partImageView,
  lessonNotesView,
  putDraftBody,
  sectionDraftView,
  tutorAdaptation,
  tutorBody,
  tutorFeedback,
} from './courses.schemas.js';
import { putDiagramBody, sectionDiagramSchema } from './diagrams.js';
import { COURSE_IMAGE_SLOTS, type CoursesService } from './courses.service.js';
import { audienceRecommendation, audienceSettings } from './audience.js';
import { DOC_KINDS, MAX_COURSE_IMAGE_BYTES, MAX_UPLOAD_BYTES } from './references.js';

// Course authoring is teacher-only; ownership is enforced per resource in the service (not owned ⇒ 404).
const teacher = { access: { roles: ['teacher'] as const } };
const idParam = z.object({ id: z.uuid() });
const tags = ['courses'];
// courseAudience: what the section inherits, so the editor can show it next to the overrides.
const sectionDetail = z.object({
  section: sectionView,
  parts: z.array(teacherPartView),
  draft: sectionDraftView.nullable(),
  diagrams: z.array(sectionDiagramSchema).default([]),
  courseAudience: audienceSettings,
});
const diagramParams = z.object({ id: z.uuid(), diagramId: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/) });
// Never carries expected answers or rubrics: safe to reuse for student sessions.
const tutorTurnView = z.discriminatedUnion('task', [tutorAdaptation.extend({ task: z.literal('adapt') }), tutorFeedback.extend({ task: z.literal('feedback') })]);
const courseUpdateView = courseView.extend({ affectedSections: z.array(z.object({ id: z.uuid(), title: z.string() })) });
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
        response: { 200: z.object({ items: z.array(courseView), nextCursor: z.string().nullable() }) },
      },
    },
    (req) => courses.listCourses(requireUser(req), req.query.limit, req.query.cursor),
  );
  app.post('/courses', { config: teacher, schema: { tags, body: createCourseBody, response: { 201: courseView } } }, async (req, reply) =>
    reply.code(201).send(await courses.createCourse(requireUser(req), req.body)),
  );
  app.get(
    '/courses/:id',
    { config: teacher, schema: { tags, params: idParam, response: { 200: z.object({ course: courseView, sections: z.array(sectionView) }) } } },
    (req) => courses.getCourse(requireUser(req), req.params.id),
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
  app.delete('/courses/:id', { config: { access: { roles: ['teacher', 'admin'] as const } }, schema: { tags, params: idParam } }, async (req, reply) => {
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
  app.get('/courses/:id/images/:slot', { config: teacher, schema: { tags, params: imageParams } }, async (req, reply) => imageReply(reply, await courses.getImage(requireUser(req), req.params.id, req.params.slot)));
  app.put(
    '/courses/:id/images/:slot',
    {
      config: { ...teacher, rateLimit: { max: 20, timeWindow: '1 minute' } },
      bodyLimit: MAX_COURSE_IMAGE_BYTES,
      schema: { tags, params: imageParams, headers: z.object({ 'content-type': z.literal('application/octet-stream') }), body: z.instanceof(Buffer), response: { 200: courseImageView } },
    },
    (req) => courses.putImage(requireUser(req), req.params.id, req.params.slot, req.body),
  );
  app.post(
    '/courses/:id/images/:slot/generate',
    { config: { ...teacher, rateLimit: { max: 5, timeWindow: '1 minute' } }, schema: { tags, params: imageParams, response: { 200: courseImageView } } },
    (req) => courses.generateImage(requireUser(req), req.params.id, req.params.slot),
  );

  /* sections */
  app.post(
    '/courses/:id/section-assist',
    { config: { ...teacher, rateLimit: { max: 10, timeWindow: '1 minute' } }, schema: { tags, params: idParam, body: sectionAssistBody, response: { 200: sectionAssistView } } },
    (req) => courses.assistSection(requireUser(req), req.params.id, req.body),
  );
  app.post('/courses/:id/sections', { config: teacher, schema: { tags, params: idParam, body: createSectionBody, response: { 201: sectionView } } }, async (req, reply) =>
    reply.code(201).send(await courses.createSection(requireUser(req), req.params.id, req.body)),
  );
  app.put('/courses/:id/sections/order', { config: teacher, schema: { tags, params: idParam, body: reorderBody } }, async (req, reply) => {
    await courses.reorderSections(requireUser(req), req.params.id, req.body.ids);
    return reply.code(204).send();
  });
  app.get(
    '/sections/:id',
    { config: teacher, schema: { tags, params: idParam, response: { 200: sectionDetail } } },
    (req) => courses.getSection(requireUser(req), req.params.id),
  );
  app.patch('/sections/:id', { config: teacher, schema: { tags, params: idParam, body: updateSectionBody, response: { 200: sectionView } } }, (req) =>
    courses.updateSection(requireUser(req), req.params.id, req.body),
  );
  app.get('/sections/:id/notes', { config: teacher, schema: { tags, params: idParam, response: { 200: lessonNotesView } } }, (req) =>
    courses.getNotes(requireUser(req), req.params.id),
  );
  app.put(
    '/sections/:id/notes',
    {
      config: { ...teacher, rateLimit: { max: 30, timeWindow: '1 minute' } },
      bodyLimit: 2 * 1024 * 1024,
      schema: { tags, params: idParam, body: lessonNotesBody, response: { 200: lessonNotesView } },
    },
    (req) => courses.putNotes(requireUser(req), req.params.id, req.body),
  );
  app.delete('/sections/:id', { config: teacher, schema: { tags, params: idParam } }, async (req, reply) => {
    await courses.deleteSection(requireUser(req), req.params.id);
    return reply.code(204).send();
  });
  app.post('/sections/:id/duplicate', { config: teacher, schema: { tags, params: idParam, response: { 201: sectionView } } }, async (req, reply) =>
    reply.code(201).send(await courses.duplicateSection(requireUser(req), req.params.id)),
  );
  app.post(
    '/sections/:id/generate',
    {
      config: { ...teacher, rateLimit: { max: 10, timeWindow: '1 minute' } },
      schema: { tags, params: idParam, headers: z.object({ 'idempotency-key': z.string().min(8).max(100).optional() }), response: { 202: jobView } },
    },
    async (req, reply) => reply.code(202).send(await courses.requestGeneration(requireUser(req), req.params.id, req.headers['idempotency-key'])),
  );
  // Live tutor turn (preview): one LLM call per adapted part or answered question, so a tighter limit.
  app.post(
    '/sections/:id/tutor',
    { config: { ...teacher, rateLimit: { max: 30, timeWindow: '1 minute' } }, schema: { tags, params: idParam, body: tutorBody, response: { 200: tutorTurnView } } },
    (req) => courses.tutor(requireUser(req), req.params.id, req.body),
  );
  app.post(
    '/sections/:id/approve',
    { config: teacher, schema: { tags, params: idParam, response: { 200: sectionDetail } } },
    (req) => courses.approveSection(requireUser(req), req.params.id),
  );

  // Binary WAV body: Fastify sends Buffers as-is, so the response schema documents rather than serializes.
  app.post(
    '/sections/:id/speech',
    {
      config: { ...teacher, rateLimit: { max: 60, timeWindow: '1 minute' } },
      schema: { tags, params: idParam, body: z.object({ text: z.string().trim().min(1).max(1500) }), response: { 200: z.instanceof(Buffer).describe('audio/wav') } },
    },
    async (req, reply) => reply.type('audio/wav').header('cache-control', 'private, max-age=86400').send(await courses.speech(requireUser(req), req.params.id, req.body.text)),
  );

  // Costs an AI image call when the part has no image/page yet: rate limited, quota-checked in the AI gateway.
  app.post(
    '/sections/:id/part-image',
    { config: { ...teacher, rateLimit: { max: 10, timeWindow: '1 minute' } }, schema: { tags, params: idParam, body: partImageBody, response: { 200: partImageView } } },
    (req) => courses.partImage(requireUser(req), req.params.id, req.body),
  );
  app.post('/sections/:id/draft/accept', { config: teacher, schema: { tags, params: idParam, response: { 200: sectionDetail } } }, (req) =>
    courses.acceptDraft(requireUser(req), req.params.id),
  );
  app.put('/sections/:id/draft', { config: teacher, schema: { tags, params: idParam, body: putDraftBody, response: { 200: sectionDetail } } }, (req) =>
    courses.updateDraft(requireUser(req), req.params.id, req.body),
  );
  app.post('/sections/:id/draft/discard', { config: teacher, schema: { tags, params: idParam, response: { 200: sectionDetail } } }, (req) =>
    courses.discardDraft(requireUser(req), req.params.id),
  );

  app.patch(
    '/sections/:id/diagrams/:diagramId',
    { config: teacher, schema: { tags, params: diagramParams, body: putDiagramBody, response: { 200: sectionDetail } } },
    (req) => courses.updateDiagram(requireUser(req), req.params.id, req.params.diagramId, req.body),
  );
  app.delete(
    '/sections/:id/diagrams/:diagramId',
    { config: teacher, schema: { tags, params: diagramParams, response: { 200: sectionDetail } } },
    (req) => courses.deleteDiagram(requireUser(req), req.params.id, req.params.diagramId),
  );
  app.post(
    '/sections/:id/diagrams/:diagramId/regenerate',
    {
      config: { ...teacher, rateLimit: { max: 10, timeWindow: '1 minute' } },
      schema: { tags, params: diagramParams, response: { 200: sectionDetail } },
    },
    (req) => courses.regenerateDiagram(requireUser(req), req.params.id, req.params.diagramId),
  );

  app.put(
    '/sections/:id/references',
    { config: teacher, schema: { tags, params: idParam, body: putReferencesBody, response: { 200: sectionView } } },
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
      config: teacher,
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
    { config: { ...teacher, rateLimit: { max: 120, timeWindow: '1 minute' } }, schema: { tags, params: unitParams, response: { 200: z.instanceof(Buffer).describe('image/png | image/jpeg | image/webp') } } },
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
  app.post('/sections/:id/parts', { config: teacher, schema: { tags, params: idParam, body: createPartBody, response: { 201: teacherPartView } } }, async (req, reply) =>
    reply.code(201).send(await courses.createPart(requireUser(req), req.params.id, req.body)),
  );
  app.put('/sections/:id/parts/order', { config: teacher, schema: { tags, params: idParam, body: reorderBody } }, async (req, reply) => {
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
