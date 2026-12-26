import { and, count, desc, eq, ilike, inArray, lt, or, type SQL } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Db } from '../../db/client.js';
import { auditLogs, conversations, courses, courseStaff, organizationTeachers, sessions, users } from '../../db/schema.js';
import { audit } from '../../shared/audit.js';
import { requireUser } from '../../shared/http/access.js';
import { AppError, must } from '../../shared/http/errors.js';
import { VOICE_ENGINES, type AiService } from '../ai/ai.service.js';
import { MODEL_KEYS } from '../ai/llm.js';

const admin = { access: { roles: ['admin'] as const } };
const modelKey = z.enum(MODEL_KEYS);
const modelView = z.object({
  key: modelKey,
  displayName: z.string(),
  provider: z.enum(['gemini', 'openai']),
  modelId: z.string().nullable(),
  status: z.enum(['ready', 'missing_credentials', 'missing_model']),
  active: z.boolean(),
});
const voiceView = z.object({
  engine: z.enum(VOICE_ENGINES),
  gemini: z.object({ status: z.enum(['ready', 'missing_credentials', 'missing_model']), modelId: z.string().nullable(), voice: z.string() }),
});
const userView = z.object({
  id: z.uuid(),
  username: z.string(),
  email: z.string().nullable(),
  displayName: z.string(),
  role: z.enum(['admin', 'teacher', 'student', 'organization']),
  disabled: z.boolean(),
  createdAt: z.date(),
  lastLoginAt: z.date().nullable(),
});

export const adminRoutes: FastifyPluginAsyncZod<{ db: Db; ai: AiService }> = async (app, { db, ai }) => {
  app.get(
    '/admin/overview',
    { config: admin, schema: { tags: ['admin'], response: { 200: z.object({ users: z.record(z.string(), z.number()), conversations: z.number() }) } } },
    async () => {
      const rows = await db.select({ role: users.role, n: count() }).from(users).groupBy(users.role);
      const [conv] = await db.select({ n: count() }).from(conversations);
      return { users: Object.fromEntries(rows.map((r) => [r.role, r.n])), conversations: conv?.n ?? 0 };
    },
  );

  app.get(
    '/admin/users',
    {
      config: admin,
      schema: {
        tags: ['admin'],
        querystring: z.object({ q: z.string().trim().max(100).optional(), role: z.enum(['admin', 'teacher', 'student', 'organization']).optional(), limit: z.coerce.number().int().min(1).max(100).default(50) }),
        response: { 200: z.object({ items: z.array(userView) }) },
      },
    },
    async (req) => {
      const { q, role, limit } = req.query;
      const where: SQL[] = [];
      if (role) where.push(eq(users.role, role));
      if (q) {
        const like = `%${q.replace(/[%_\\]/g, '\\$&')}%`;
        where.push(must(or(ilike(users.username, like), ilike(users.displayName, like), ilike(users.email, like))));
      }
      const items = await db.select().from(users).where(and(...where)).orderBy(desc(users.createdAt)).limit(limit);
      return { items };
    },
  );

  app.patch(
    '/admin/users/:id',
    {
      config: admin,
      schema: {
        tags: ['admin'],
        params: z.object({ id: z.uuid() }),
        body: z.object({ disabled: z.boolean().optional(), role: z.enum(['teacher', 'student', 'organization']).optional() }).refine((b) => b.disabled !== undefined || b.role !== undefined),
        response: { 200: userView },
      },
    },
    async (req) => {
      const actor = requireUser(req);
      if (req.params.id === actor.id) throw new AppError(400, 'CANNOT_MODIFY_SELF', 'You cannot change your own account here');
      const [target] = await db.select().from(users).where(eq(users.id, req.params.id)).limit(1);
      if (!target) throw new AppError(404, 'NOT_FOUND', 'Resource not found');
      if (target.role === 'admin') throw new AppError(403, 'FORBIDDEN', 'Administrator accounts are managed by provisioning');
      const [updated] = await db.transaction(async (tx) => {
        const row = await tx.update(users).set(req.body).where(eq(users.id, target.id)).returning();
        if (req.body.role && req.body.role !== target.role) {
          // A role change ends what the old role carried: an organization's teacher links (and the assignments on its
          // courses); a teacher's organization links and course assignments. Sessions end so the new role applies at once.
          if (target.role === 'organization') {
            await tx.delete(courseStaff).where(inArray(courseStaff.courseId, tx.select({ id: courses.id }).from(courses).where(eq(courses.ownerId, target.id))));
            await tx.delete(organizationTeachers).where(eq(organizationTeachers.organizationId, target.id));
          }
          if (target.role === 'teacher') {
            await tx.delete(courseStaff).where(eq(courseStaff.userId, target.id));
            await tx.delete(organizationTeachers).where(eq(organizationTeachers.teacherId, target.id));
          }
          await tx.delete(sessions).where(eq(sessions.userId, target.id));
        }
        return row;
      });
      if (req.body.disabled) await db.delete(sessions).where(eq(sessions.userId, target.id));
      await audit(db, { actorId: actor.id, action: 'admin.user_updated', targetType: 'user', targetId: target.id, metadata: { ...req.body }, ip: req.ip });
      return must(updated);
    },
  );

  app.get(
    '/admin/audit-logs',
    {
      config: admin,
      schema: {
        tags: ['admin'],
        querystring: z.object({ before: z.iso.datetime().optional(), limit: z.coerce.number().int().min(1).max(100).default(50) }),
        response: {
          200: z.object({
            items: z.array(z.object({ id: z.uuid(), actor: z.string().nullable(), action: z.string(), targetType: z.string().nullable(), targetId: z.string().nullable(), metadata: z.record(z.string(), z.unknown()), createdAt: z.date() })),
          }),
        },
      },
    },
    async (req) => {
      const items = await db
        .select({ id: auditLogs.id, actor: users.username, action: auditLogs.action, targetType: auditLogs.targetType, targetId: auditLogs.targetId, metadata: auditLogs.metadata, createdAt: auditLogs.createdAt })
        .from(auditLogs)
        .leftJoin(users, eq(users.id, auditLogs.actorId))
        .where(req.query.before ? lt(auditLogs.createdAt, new Date(req.query.before)) : undefined)
        .orderBy(desc(auditLogs.createdAt))
        .limit(req.query.limit);
      return { items };
    },
  );

  app.get('/admin/ai/models', { config: admin, schema: { tags: ['admin'], response: { 200: z.object({ items: z.array(modelView) }) } } }, async () => ({
    items: await ai.listModels(),
  }));

  app.post(
    '/admin/ai/models/:key/test',
    {
      config: { ...admin, rateLimit: { max: 10, timeWindow: '1 minute' } },
      schema: { tags: ['admin'], params: z.object({ key: modelKey }), response: { 200: z.object({ key: modelKey, ok: z.boolean(), code: z.string(), testedAt: z.string() }) } },
    },
    async (req) => ai.testModel(req.params.key, requireUser(req).id),
  );

  app.get('/admin/ai/voice', { config: admin, schema: { tags: ['admin'], response: { 200: voiceView } } }, () => ai.voiceSettings());

  app.put(
    '/admin/ai/voice',
    { config: admin, schema: { tags: ['admin'], body: z.object({ engine: z.enum(VOICE_ENGINES) }), response: { 200: voiceView } } },
    async (req) => ai.setVoiceEngine(req.body.engine, requireUser(req).id),
  );

  app.put(
    '/admin/ai/active-model',
    { config: admin, schema: { tags: ['admin'], body: z.object({ key: modelKey }), response: { 200: z.object({ items: z.array(modelView) }) } } },
    async (req) => ({ items: await ai.activate(req.body.key, requireUser(req).id) }),
  );

  app.get(
    '/admin/ai/usage',
    {
      config: admin,
      schema: {
        tags: ['admin'],
        response: {
          200: z.object({
            pricingConfigured: z.boolean(),
            byModel: z.array(z.object({ modelKey: z.string(), feature: z.string(), requests: z.number(), errors: z.number(), inputTokens: z.number(), outputTokens: z.number(), costUsd: z.string().nullable() })),
            recentErrors: z.array(z.object({ id: z.uuid(), modelKey: z.string(), feature: z.string(), errorCode: z.string().nullable(), createdAt: z.date() })),
          }),
        },
      },
    },
    () => ai.usageSummary(),
  );
};
