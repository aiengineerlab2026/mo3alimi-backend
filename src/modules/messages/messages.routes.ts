import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireUser } from '../../shared/http/access.js';
import type { MessagesService } from './messages.service.js';

const anyone = { access: { roles: ['admin', 'teacher', 'student', 'organization'] as const } };
const tags = ['messages'];
const role = z.enum(['admin', 'teacher', 'student', 'organization']);
const threadView = z.object({
  id: z.uuid(),
  other: z.object({ id: z.string(), displayName: z.string(), role }),
  asTeacher: z.boolean(),
  lastMessage: z.object({ body: z.string(), mine: z.boolean(), createdAt: z.date() }).nullable(),
  unread: z.boolean(),
  updatedAt: z.date(),
});
const conversation = z.object({ thread: threadView, canWrite: z.boolean(), messages: z.array(z.object({ id: z.uuid(), body: z.string(), mine: z.boolean(), createdAt: z.date() })) });
const contact = z.object({ id: z.uuid(), displayName: z.string(), role, courses: z.array(z.string()) });
const idParam = z.object({ id: z.uuid() });

export const messagesRoutes: FastifyPluginAsyncZod<{ messages: MessagesService }> = async (app, { messages }) => {
  app.get('/messages/threads', { config: anyone, schema: { tags, response: { 200: z.object({ items: z.array(threadView) }) } } }, (req) => messages.threads(requireUser(req)));
  app.get('/messages/contacts', { config: anyone, schema: { tags, response: { 200: z.object({ learners: z.array(contact), teachers: z.array(contact) }) } } }, (req) => messages.contacts(requireUser(req)));
  app.post(
    '/messages/threads',
    { config: { ...anyone, rateLimit: { max: 30, timeWindow: '1 minute' } }, schema: { tags, body: z.object({ userId: z.uuid() }), response: { 200: threadView } } },
    (req) => messages.open(requireUser(req), req.body.userId),
  );
  app.get('/messages/threads/:id', { config: anyone, schema: { tags, params: idParam, response: { 200: conversation } } }, (req) => messages.read(requireUser(req), req.params.id));
  app.post(
    '/messages/threads/:id/messages',
    { config: { ...anyone, rateLimit: { max: 30, timeWindow: '1 minute' } }, schema: { tags, params: idParam, body: z.object({ body: z.string().trim().min(1).max(4000) }), response: { 200: conversation } } },
    (req) => messages.send(requireUser(req), req.params.id, req.body.body),
  );
};
