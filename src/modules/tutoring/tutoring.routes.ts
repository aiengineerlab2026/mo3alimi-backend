import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireUser } from '../../shared/http/access.js';
import type { TutoringService } from './tutoring.service.js';
import { afterBody, sessionView, startSessionBody, turnBody, videoProgressBody } from './tutoring.schemas.js';

// Previews start for course owners; members learn through /courses/:id/learn. Sessions are scoped to their user.
const teacher = { access: { roles: ['teacher', 'admin', 'organization'] as const } };
const anyone = { access: { roles: ['admin', 'teacher', 'student', 'organization'] as const } };
const idParam = z.object({ id: z.uuid() });
const tags = ['tutoring'];

export const tutoringRoutes: FastifyPluginAsyncZod<{ tutoring: TutoringService }> = async (app, { tutoring }) => {
  app.post(
    '/learning-sessions',
    { config: { ...teacher, rateLimit: { max: 20, timeWindow: '1 minute' } }, schema: { tags, body: startSessionBody, response: { 200: sessionView } } },
    (req) => tutoring.start(requireUser(req), req.body),
  );
  app.post(
    '/courses/:id/learn',
    { config: { ...anyone, rateLimit: { max: 20, timeWindow: '1 minute' } }, schema: { tags, params: idParam, response: { 200: sessionView } } },
    (req) => tutoring.learn(requireUser(req), req.params.id),
  );
  app.get('/learning-sessions/:id', { config: anyone, schema: { tags, params: idParam, response: { 200: sessionView } } }, (req) => tutoring.get(requireUser(req), req.params.id));
  app.post(
    '/learning-sessions/:id/turns',
    { config: { ...anyone, rateLimit: { max: 30, timeWindow: '1 minute' } }, schema: { tags, params: idParam, body: turnBody, response: { 200: sessionView } } },
    (req) => tutoring.turn(requireUser(req), req.params.id, req.body),
  );
  app.post(
    '/learning-sessions/:id/after',
    { config: { ...anyone, rateLimit: { max: 10, timeWindow: '1 minute' } }, schema: { tags, params: idParam, body: afterBody, response: { 200: sessionView } } },
    (req) => tutoring.after(requireUser(req), req.params.id, req.body),
  );
  app.post(
    '/learning-sessions/:id/video',
    { config: { ...anyone, rateLimit: { max: 60, timeWindow: '1 minute' } }, schema: { tags, params: idParam, body: videoProgressBody, response: { 200: sessionView } } },
    (req) => tutoring.videoProgress(requireUser(req), req.params.id, req.body),
  );
  // Generates a picture the tutor suggested for one of its replies (image bytes, not JSON).
  app.post(
    '/learning-sessions/:id/messages/:messageId/illustration',
    { config: { ...anyone, rateLimit: { max: 10, timeWindow: '1 minute' } }, schema: { tags, params: z.object({ id: z.uuid(), messageId: z.uuid() }) } },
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
