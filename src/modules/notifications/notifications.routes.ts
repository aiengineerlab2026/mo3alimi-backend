import { and, count, desc, eq, inArray, isNull } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Db } from '../../db/client.js';
import { notifications } from '../../db/schema.js';
import { requireUser } from '../../shared/http/access.js';

const anyone = { access: { roles: ['admin', 'teacher', 'student', 'organization'] as const } };
const tags = ['notifications'];
const item = z.object({ id: z.uuid(), kind: z.enum(['exercise_assigned', 'course_invite', 'message', 'organization_invite', 'course_assigned', 'class_invite', 'exam_published']), targetId: z.uuid(), text: z.string(), read: z.boolean(), createdAt: z.date() });

/** The caller's own notifications only (filtered by user in SQL). */
export const notificationsRoutes: FastifyPluginAsyncZod<{ db: Db }> = async (app, { db }) => {
  app.get('/me/notifications', { config: anyone, schema: { tags, response: { 200: z.object({ items: z.array(item), unread: z.number().int() }) } } }, async (req) => {
    const user = requireUser(req);
    const rows = await db.select().from(notifications).where(eq(notifications.userId, user.id)).orderBy(desc(notifications.createdAt)).limit(50);
    const [unread] = await db.select({ n: count() }).from(notifications).where(and(eq(notifications.userId, user.id), isNull(notifications.readAt)));
    return { items: rows.map((r) => ({ id: r.id, kind: r.kind as z.infer<typeof item>['kind'], targetId: r.targetId, text: r.text, read: !!r.readAt, createdAt: r.createdAt })), unread: unread?.n ?? 0 };
  });
  // Marks the given notifications read (all of the caller's when `ids` is omitted).
  app.post('/me/notifications/read', { config: anyone, schema: { tags, body: z.object({ ids: z.array(z.uuid()).max(100).optional() }) } }, async (req, reply) => {
    const user = requireUser(req);
    await db
      .update(notifications)
      .set({ readAt: new Date() })
      .where(and(eq(notifications.userId, user.id), isNull(notifications.readAt), req.body.ids ? inArray(notifications.id, req.body.ids) : undefined));
    return reply.code(204).send();
  });
};
