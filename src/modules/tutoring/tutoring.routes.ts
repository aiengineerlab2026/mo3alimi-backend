import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireUser } from '../../shared/http/access.js';
import type { TutoringService } from './tutoring.service.js';
import { sessionView, startSessionBody, turnBody, videoProgressBody } from './tutoring.schemas.js';

// Teacher previews only for now: student sessions need enrolment, which the platform does not have yet.
const teacher = { access: { roles: ['teacher'] as const } };
const idParam = z.object({ id: z.uuid() });
const tags = ['tutoring'];

export const tutoringRoutes: FastifyPluginAsyncZod<{ tutoring: TutoringService }> = async (app, { tutoring }) => {
  app.post(
    '/learning-sessions',
    { config: { ...teacher, rateLimit: { max: 20, timeWindow: '1 minute' } }, schema: { tags, body: startSessionBody, response: { 200: sessionView } } },
    (req) => tutoring.start(requireUser(req), req.body),
  );
  app.get('/learning-sessions/:id', { config: teacher, schema: { tags, params: idParam, response: { 200: sessionView } } }, (req) => tutoring.get(requireUser(req), req.params.id));
  app.post(
    '/learning-sessions/:id/turns',
    { config: { ...teacher, rateLimit: { max: 30, timeWindow: '1 minute' } }, schema: { tags, params: idParam, body: turnBody, response: { 200: sessionView } } },
    (req) => tutoring.turn(requireUser(req), req.params.id, req.body),
  );
  app.post(
    '/learning-sessions/:id/video',
    { config: { ...teacher, rateLimit: { max: 60, timeWindow: '1 minute' } }, schema: { tags, params: idParam, body: videoProgressBody, response: { 200: sessionView } } },
    (req) => tutoring.videoProgress(requireUser(req), req.params.id, req.body),
  );
  // Generates a picture the tutor suggested for one of its replies (image bytes, not JSON).
  app.post(
    '/learning-sessions/:id/messages/:messageId/illustration',
    { config: { ...teacher, rateLimit: { max: 10, timeWindow: '1 minute' } }, schema: { tags, params: z.object({ id: z.uuid(), messageId: z.uuid() }) } },
    async (req, reply) => {
      const img = await tutoring.illustration(requireUser(req), req.params.id, req.params.messageId);
      return reply
        .header('content-type', img.mimeType)
        .header('x-content-type-options', 'nosniff')
        .header('content-security-policy', "default-src 'none'; sandbox")
        .header('cache-control', 'private, no-store')
        .send(img.bytes);
    },
  );
  app.delete('/learning-sessions/:id', { config: teacher, schema: { tags, params: idParam } }, async (req, reply) => {
    await tutoring.remove(requireUser(req), req.params.id);
    return reply.code(204).send();
  });
};
