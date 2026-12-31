import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireUser } from '../../shared/http/access.js';
import { promptId, promptListView } from './prompts.schemas.js';
import type { PromptsService } from './prompts.service.js';

const signedIn = { access: { roles: ['student', 'teacher', 'admin', 'organization'] as const } };

export const promptsRoutes: FastifyPluginAsyncZod<{ prompts: PromptsService }> = async (app, { prompts }) => {
  app.get(
    '/prompts',
    { config: signedIn, schema: { tags: ['prompts'], response: { 200: promptListView } } },
    (req) => prompts.list(requireUser(req)),
  );
  app.delete('/prompts', { config: signedIn, schema: { tags: ['prompts'] } }, async (req, reply) => {
    await prompts.removeAll(requireUser(req));
    return reply.code(204).send();
  });
  app.delete(
    '/prompts/:id',
    { config: signedIn, schema: { tags: ['prompts'], params: z.object({ id: promptId }) } },
    async (req, reply) => {
      await prompts.remove(requireUser(req), req.params.id);
      return reply.code(204).send();
    },
  );
};
