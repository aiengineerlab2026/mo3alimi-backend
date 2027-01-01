import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { RATINGS } from './evaluation.js';
import { IMAGE_MIME } from './references.js';
import { CERTIFICATE_TEMPLATES } from './courses.schemas.js';
import { requireUser } from '../../shared/http/access.js';
import type { CommunityService } from './community.service.js';

const anyone = { access: { roles: ['admin', 'teacher', 'student', 'organization'] as const } };
const owner = { access: { roles: ['teacher', 'admin', 'organization'] as const } };
const idParam = z.object({ id: z.uuid() });
const tags = ['community'];
const MAX_INVITES = 50;

const courseCard = z.object({
  id: z.uuid(),
  title: z.string(),
  description: z.string(),
  language: z.enum(['ar', 'en']),
  visibility: z.enum(['private', 'public']),
  logoAt: z.string().nullable(),
  bannerAt: z.string().nullable(),
  logoUrl: z.string().nullable(), // signed direct R2 link, or null
  bannerUrl: z.string().nullable(),
  lessonCount: z.number().int(),
  lessons: z.array(z.string()),
  grade: z.string(),
  owner: z.object({ id: z.uuid(), displayName: z.string(), role: z.enum(['admin', 'teacher', 'student', 'organization']) }),
});
const progress = z.object({
  status: z.enum(['not_started', 'active', 'finished']),
  lessonIndex: z.number().int(),
  lessonCount: z.number().int(),
  partIndex: z.number().int(),
  percent: z.number().int(),
  lastActiveAt: z.date().nullable(),
  evaluations: z.array(z.object({ lessonId: z.uuid(), lessonIndex: z.number().int(), rating: z.enum(RATINGS).nullable(), correct: z.number().int(), questions: z.number().int(), completedQuestions: z.number().int(), completedParts: z.number().int(), understoodParts: z.number().int(), advancedQuestions: z.number().int(), completed: z.boolean() })),
});
const overview = courseCard.extend({
  targetAudience: z.string(),
  updatedAt: z.date(),
  lessons: z.array(z.object({ id: z.uuid(), title: z.string(), summary: z.string(), parts: z.number().int(), partTitles: z.array(z.string()) })),
  isOwner: z.boolean(),
  joined: z.boolean(),
  invited: z.boolean(),
  canJoin: z.boolean(),
  canDuplicate: z.boolean(),
  progress: progress.nullable(),
});
const membersView = z.object({
  members: z.array(z.object({ userId: z.uuid(), displayName: z.string(), role: z.enum(['admin', 'teacher', 'student', 'organization']), joinedAt: z.date(), progress })),
  invites: z.array(z.object({ id: z.uuid(), userId: z.uuid(), displayName: z.string(), createdAt: z.date() })),
});
const analyticsQuestion = z.object({ partIndex: z.number().int(), title: z.string(), answered: z.number().int(), firstTryAccuracy: z.number().int().nullable(), understoodAccuracy: z.number().int().nullable(), avgAnswers: z.number().nullable() });
const profileCourse = courseCard.extend({ profileVisible: z.boolean() });
const profileView = z.object({
  id: z.uuid(),
  displayName: z.string(),
  role: z.enum(['admin', 'teacher', 'student', 'organization']),
  headline: z.string(),
  bio: z.string(),
  createdAt: z.date(),
  own: z.boolean(),
  teaches: z.array(profileCourse),
  learns: z.array(profileCourse),
});
const oneLine = (max: number) => z.string().trim().max(max).transform((s) => s.replace(/\p{Cc}/gu, ' '));

export const communityRoutes: FastifyPluginAsyncZod<{ community: CommunityService }> = async (app, { community }) => {
  app.get(
    '/catalog',
    {
      config: anyone,
      schema: {
        tags,
        querystring: z.object({ cursor: z.string().max(200).optional(), templates: z.enum(['1']).optional() }),
        response: { 200: z.object({ items: z.array(courseCard.extend({ joined: z.boolean(), isOwner: z.boolean() })), nextCursor: z.string().nullable() }) },
      },
    },
    (req) => community.catalog(requireUser(req), { cursor: req.query.cursor, templates: req.query.templates === '1' }),
  );
  // Signed-out visitors: the listed courses only, without owner ids, images or membership.
  app.get(
    '/public/catalog',
    {
      config: { access: 'public', rateLimit: { max: 60, timeWindow: '1 minute' } },
      schema: {
        tags,
        querystring: z.object({ cursor: z.string().max(200).optional() }),
        response: { 200: z.object({ items: z.array(courseCard.pick({ id: true, title: true, description: true, language: true, grade: true, lessonCount: true, logoAt: true, bannerAt: true, logoUrl: true, bannerUrl: true }).extend({ teacher: z.string() })), nextCursor: z.string().nullable() }) },
      },
    },
    (req) => community.publicCatalog(req.query.cursor),
  );
  app.get(
    '/public/courses/:id/images/:slot',
    { config: { access: 'public', rateLimit: { max: 120, timeWindow: '1 minute' } }, schema: { tags, params: z.object({ id: z.uuid(), slot: z.enum(['logo', 'banner']) }) } },
    async (req, reply) => {
      const img = await community.publicImage(req.params.id, req.params.slot);
      return reply
        .header('content-type', IMAGE_MIME[img.kind as keyof typeof IMAGE_MIME])
        .header('x-content-type-options', 'nosniff')
        .header('content-security-policy', "default-src 'none'; sandbox")
        .header('cache-control', 'private, no-store')
        .send(img.content);
    },
  );
  app.get('/courses/:id/overview', { config: anyone, schema: { tags, params: idParam, response: { 200: overview } } }, (req) => community.overview(requireUser(req), req.params.id));
  app.post(
    '/courses/:id/join',
    { config: { ...anyone, rateLimit: { max: 20, timeWindow: '1 minute' } }, schema: { tags, params: idParam, response: { 200: overview } } },
    (req) => community.join(requireUser(req), req.params.id),
  );
  // Teachers copy admin library courses into their own (private) course.
  app.post(
    '/courses/:id/duplicate',
    { config: { access: { roles: ['organization'] as const }, rateLimit: { max: 5, timeWindow: '1 minute' } }, schema: { tags, params: idParam, response: { 201: z.object({ id: z.uuid() }) } } },
    async (req, reply) => reply.code(201).send(await community.duplicate(requireUser(req), req.params.id)),
  );

  /* the course owner: members, invites */
  app.get(
    '/courses/:id/analytics',
    {
      config: owner,
      schema: {
        tags,
        params: idParam,
        response: {
          200: z.object({
            lessons: z.array(z.object({ id: z.uuid(), index: z.number().int(), title: z.string(), answered: z.number().int(), firstTryAccuracy: z.number().int().nullable(), questions: z.array(analyticsQuestion) })),
            weakest: z.array(analyticsQuestion.extend({ lessonIndex: z.number().int(), lessonTitle: z.string() })),
          }),
        },
      },
    },
    (req) => community.analytics(requireUser(req), req.params.id),
  );
  app.get('/courses/:id/members', { config: owner, schema: { tags, params: idParam, response: { 200: membersView } } }, (req) => community.members(requireUser(req), req.params.id));
  app.post(
    '/courses/:id/invites',
    // Strict and audited: the result tells which emails have accounts, so bulk lookups are capped.
    {
      config: { ...owner, rateLimit: { max: 5, timeWindow: '1 minute' } },
      schema: {
        tags,
        params: idParam,
        body: z.object({ emails: z.array(z.email().max(254)).min(1).max(MAX_INVITES) }),
        response: { 200: membersView.extend({ results: z.object({ invited: z.array(z.string()), alreadyMember: z.array(z.string()), notFound: z.array(z.string()) }) }) },
      },
    },
    (req) => community.invite(requireUser(req), req.params.id, req.body.emails),
  );
  app.delete(
    '/courses/:id/invites/:inviteId',
    { config: owner, schema: { tags, params: z.object({ id: z.uuid(), inviteId: z.uuid() }), response: { 200: membersView } } },
    (req) => community.cancelInvite(requireUser(req), req.params.id, req.params.inviteId),
  );
  app.delete(
    '/courses/:id/members/:userId',
    { config: owner, schema: { tags, params: z.object({ id: z.uuid(), userId: z.uuid() }), response: { 200: membersView } } },
    (req) => community.removeMember(requireUser(req), req.params.id, req.params.userId),
  );

  /* the caller's own invitations, learning and profile */
  app.get(
    '/me/invites',
    { config: anyone, schema: { tags, response: { 200: z.object({ items: z.array(z.object({ id: z.uuid(), createdAt: z.date(), course: courseCard })) }) } } },
    (req) => community.myInvites(requireUser(req)),
  );
  app.delete('/me/invites/:id', { config: anyone, schema: { tags, params: idParam } }, async (req, reply) => {
    await community.declineInvite(requireUser(req), req.params.id);
    return reply.code(204).send();
  });
  app.get(
    '/me/learning',
    { config: anyone, schema: { tags, response: { 200: z.object({ items: z.array(courseCard.extend({ profileVisible: z.boolean(), certificate: z.boolean(), progress })) }) } } },
    (req) => community.myLearning(requireUser(req)),
  );
  app.get(
    '/me/certificates/:id',
    { config: anyone, schema: { tags, params: idParam, response: { 200: z.object({ number: z.string(), template: z.enum(CERTIFICATE_TEMPLATES), learner: z.string(), course: z.string(), publisher: z.string(), lessons: z.number().int(), completedAt: z.date() }) } } },
    (req) => community.certificate(requireUser(req), req.params.id),
  );
  app.patch('/me/learning/:id', { config: anyone, schema: { tags, params: idParam, body: z.object({ profileVisible: z.boolean() }) } }, async (req, reply) => {
    await community.setLearningVisible(requireUser(req), req.params.id, req.body.profileVisible);
    return reply.code(204).send();
  });
  app.get('/profiles/:id', { config: anyone, schema: { tags, params: idParam, response: { 200: profileView } } }, (req) => community.profile(requireUser(req), req.params.id));
  app.patch(
    '/me/profile',
    { config: { ...anyone, rateLimit: { max: 20, timeWindow: '1 minute' } }, schema: { tags, body: z.object({ headline: oneLine(160).optional(), bio: z.string().trim().max(2000).optional() }), response: { 200: profileView } } },
    (req) => community.updateProfile(requireUser(req), req.body),
  );
};
