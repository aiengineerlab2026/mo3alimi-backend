import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireUser } from '../../shared/http/access.js';
import type { createAiService } from './ai.service.js';

// Teachers only: the provider requires an adult speaker, and students (minors) never record a voice.
const teacher = { access: { roles: ['teacher', 'admin', 'organization'] as const } };
const tags = ['voice'];
const MAX_B64 = 4 * 1024 * 1024; // ≈3 MiB of audio: 30 s of 48 kHz mono 16-bit fits
const b64 = z.string().max(MAX_B64).regex(/^[A-Za-z0-9+/]+={0,2}$/);
const view = z.object({ available: z.boolean(), voice: z.object({ createdAt: z.string() }).nullable() });

export const voiceRoutes: FastifyPluginAsyncZod<{ ai: ReturnType<typeof createAiService> }> = async (app, { ai }) => {
  app.get('/voice', { config: teacher, schema: { tags, response: { 200: view } } }, (req) => ai.voiceProfile(requireUser(req).id));

  app.put(
    '/voice',
    {
      config: { ...teacher, rateLimit: { max: 5, timeWindow: '10 minutes' } },
      bodyLimit: 2 * MAX_B64 + 4096,
      schema: { tags, body: z.object({ source: b64, consent: b64, consentLocale: z.enum(['en-US', 'ar-XA']) }), response: { 200: view } },
    },
    (req) => {
      const user = requireUser(req);
      return ai.createVoiceProfile({ userId: user.id, feature: 'voice_clone' }, Buffer.from(req.body.source, 'base64'), Buffer.from(req.body.consent, 'base64'), req.body.consentLocale);
    },
  );

  app.delete('/voice', { config: { ...teacher, rateLimit: { max: 10, timeWindow: '1 minute' } }, schema: { tags } }, async (req, reply) => {
    await ai.deleteVoiceProfile(requireUser(req).id);
    return reply.code(204).send();
  });

  app.post(
    '/voice/preview',
    { config: { ...teacher, rateLimit: { max: 10, timeWindow: '1 minute' } }, schema: { tags, body: z.object({ language: z.enum(['ar', 'en']) }) } },
    async (req, reply) =>
      reply.type('audio/wav').header('cache-control', 'private, no-store').send(await ai.voicePreview({ userId: requireUser(req).id, feature: 'voice_clone' }, req.body.language)),
  );
};
