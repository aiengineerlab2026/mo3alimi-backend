import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireUser } from '../../shared/http/access.js';
import { username } from '../auth/auth.schemas.js';
import type { OrganizationsService } from './organizations.service.js';

const organization = { access: { roles: ['organization'] as const } };
const teacher = { access: { roles: ['teacher'] as const } };
const student = { access: { roles: ['student'] as const } };
const tags = ['organizations'];
const staffRole = z.enum(['teacher', 'editor']);
const teachersView = z.object({
  teachers: z.array(
    z.object({
      id: z.uuid(),
      username: z.string(),
      email: z.string().nullable(),
      displayName: z.string(),
      disabled: z.boolean(),
      status: z.enum(['pending', 'active']),
      linkedAt: z.date(),
      courses: z.array(z.object({ id: z.uuid(), title: z.string(), role: staffRole })),
    }),
  ),
});
const staffView = z.object({ staff: z.array(z.object({ userId: z.uuid(), displayName: z.string(), role: staffRole })), available: z.array(z.object({ id: z.uuid(), displayName: z.string() })) });
const myOrganizationsView = z.object({ items: z.array(z.object({ id: z.uuid(), displayName: z.string(), status: z.enum(['pending', 'active']), courseCount: z.number().int(), createdAt: z.date() })) });
const classesView = z.object({
  classes: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      createdAt: z.date(),
      students: z.array(z.object({ id: z.uuid(), username: z.string(), email: z.string().nullable(), displayName: z.string(), status: z.enum(['pending', 'active']) })),
      courses: z.array(z.object({ id: z.uuid(), title: z.string() })),
    }),
  ),
  courses: z.array(z.object({ id: z.uuid(), title: z.string() })),
});
const myClassesView = z.object({ items: z.array(z.object({ id: z.uuid(), name: z.string(), organization: z.string(), status: z.enum(['pending', 'active']), createdAt: z.date() })) });
const className = z.object({ name: z.string().trim().min(1).max(80) });
const idParam = z.object({ id: z.uuid() });
const staffParams = z.object({ id: z.uuid(), userId: z.uuid() });

export const organizationsRoutes: FastifyPluginAsyncZod<{ organizations: OrganizationsService }> = async (app, { organizations }) => {
  /* organization accounts */
  app.get('/organization/teachers', { config: organization, schema: { tags, response: { 200: teachersView } } }, (req) => organizations.teachers(requireUser(req)));
  app.get(
    '/organization/overview',
    { config: organization, schema: { tags, response: { 200: z.object({ courses: z.number().int(), published: z.number().int(), students: z.number().int() }) } } },
    (req) => organizations.overview(requireUser(req)),
  );
  app.get(
    '/organization/teachers/directory',
    {
      config: { ...organization, rateLimit: { max: 60, timeWindow: '1 minute' } },
      schema: { tags, querystring: z.object({ q: z.string().trim().max(80).default('') }), response: { 200: z.object({ items: z.array(z.object({ id: z.uuid(), username: z.string(), displayName: z.string() })) }) } },
    },
    (req) => organizations.directory(requireUser(req), req.query.q),
  );
  app.post(
    '/organization/teachers/link',
    { config: { ...organization, rateLimit: { max: 10, timeWindow: '1 minute' } }, schema: { tags, body: z.object({ identifier: z.string().trim().toLowerCase().min(3).max(254) }), response: { 200: teachersView } } },
    (req) => organizations.link(requireUser(req), req.body.identifier, req.ip),
  );
  app.post(
    '/organization/teachers',
    {
      config: { ...organization, rateLimit: { max: 10, timeWindow: '1 minute' } },
      schema: {
        tags,
        body: z.object({ username, email: z.email().trim().toLowerCase().max(254), displayName: z.string().trim().min(1).max(80) }),
        response: { 201: teachersView.extend({ temporaryPassword: z.string() }) },
      },
    },
    async (req, reply) => reply.code(201).send(await organizations.createTeacher(requireUser(req), req.body, req.ip)),
  );
  app.delete('/organization/teachers/:id', { config: organization, schema: { tags, params: idParam, response: { 200: teachersView } } }, (req) => organizations.unlink(requireUser(req), req.params.id, req.ip));
  app.get('/courses/:id/staff', { config: organization, schema: { tags, params: idParam, response: { 200: staffView } } }, (req) => organizations.staff(requireUser(req), req.params.id));
  app.put(
    '/courses/:id/staff/:userId',
    { config: organization, schema: { tags, params: staffParams, body: z.object({ role: staffRole }), response: { 200: staffView } } },
    (req) => organizations.assign(requireUser(req), req.params.id, req.params.userId, req.body.role, req.ip),
  );
  app.delete('/courses/:id/staff/:userId', { config: organization, schema: { tags, params: staffParams, response: { 200: staffView } } }, (req) =>
    organizations.unassign(requireUser(req), req.params.id, req.params.userId, req.ip),
  );

  /* classes (organization accounts) */
  app.get(
    '/organization/students',
    {
      config: { ...organization, rateLimit: { max: 60, timeWindow: '1 minute' } },
      schema: {
        tags,
        querystring: z.object({ q: z.string().trim().max(80).default('') }),
        response: {
          200: z.object({
            items: z.array(z.object({ id: z.uuid(), username: z.string(), displayName: z.string(), classes: z.array(z.object({ id: z.uuid(), name: z.string(), status: z.enum(['pending', 'active']) })) })),
          }),
        },
      },
    },
    (req) => organizations.students(requireUser(req), req.query.q),
  );
  app.get('/organization/classes', { config: organization, schema: { tags, response: { 200: classesView } } }, (req) => organizations.classList(requireUser(req)));
  app.post('/organization/classes', { config: { ...organization, rateLimit: { max: 30, timeWindow: '1 minute' } }, schema: { tags, body: className, response: { 201: classesView } } }, async (req, reply) =>
    reply.code(201).send(await organizations.createClass(requireUser(req), req.body.name, req.ip)),
  );
  app.patch('/organization/classes/:id', { config: organization, schema: { tags, params: idParam, body: className, response: { 200: classesView } } }, (req) => organizations.renameClass(requireUser(req), req.params.id, req.body.name));
  app.delete('/organization/classes/:id', { config: organization, schema: { tags, params: idParam, response: { 200: classesView } } }, (req) => organizations.deleteClass(requireUser(req), req.params.id, req.ip));
  app.get(
    '/organization/classes/:id/students/directory',
    {
      config: { ...organization, rateLimit: { max: 60, timeWindow: '1 minute' } },
      schema: {
        tags,
        params: idParam,
        querystring: z.object({ q: z.string().trim().max(80).default('') }),
        response: { 200: z.object({ items: z.array(z.object({ id: z.uuid(), username: z.string(), displayName: z.string(), connected: z.boolean() })) }) },
      },
    },
    (req) => organizations.studentDirectory(requireUser(req), req.params.id, req.query.q),
  );
  app.post(
    '/organization/classes/:id/students/requests',
    { config: { ...organization, rateLimit: { max: 20, timeWindow: '1 minute' } }, schema: { tags, params: idParam, body: z.object({ studentIds: z.array(z.uuid()).min(1).max(50) }), response: { 200: classesView } } },
    (req) => organizations.addStudents(requireUser(req), req.params.id, [...new Set(req.body.studentIds)], req.ip),
  );
  app.post(
    '/organization/classes/:id/students/link',
    { config: { ...organization, rateLimit: { max: 20, timeWindow: '1 minute' } }, schema: { tags, params: idParam, body: z.object({ identifier: z.string().trim().toLowerCase().min(3).max(254) }), response: { 200: classesView } } },
    (req) => organizations.addStudent(requireUser(req), req.params.id, req.body.identifier, req.ip),
  );
  app.post(
    '/organization/classes/:id/students',
    {
      config: { ...organization, rateLimit: { max: 20, timeWindow: '1 minute' } },
      schema: {
        tags,
        params: idParam,
        // Email optional: young students often have none.
        body: z.object({ username, email: z.email().trim().toLowerCase().max(254).nullable().default(null), displayName: z.string().trim().min(1).max(80) }),
        response: { 201: classesView.extend({ temporaryPassword: z.string() }) },
      },
    },
    async (req, reply) => reply.code(201).send(await organizations.createStudent(requireUser(req), req.params.id, req.body, req.ip)),
  );
  app.delete('/organization/classes/:id/students/:userId', { config: organization, schema: { tags, params: staffParams, response: { 200: classesView } } }, (req) =>
    organizations.removeStudent(requireUser(req), req.params.id, req.params.userId, req.ip),
  );
  app.put('/organization/classes/:id/courses/:courseId', { config: organization, schema: { tags, params: z.object({ id: z.uuid(), courseId: z.uuid() }), response: { 200: classesView } } }, (req) =>
    organizations.assignCourse(requireUser(req), req.params.id, req.params.courseId, req.ip),
  );
  app.delete('/organization/classes/:id/courses/:courseId', { config: organization, schema: { tags, params: z.object({ id: z.uuid(), courseId: z.uuid() }), response: { 200: classesView } } }, (req) =>
    organizations.unassignCourse(requireUser(req), req.params.id, req.params.courseId, req.ip),
  );

  /* students */
  app.get('/me/classes', { config: student, schema: { tags, response: { 200: myClassesView } } }, (req) => organizations.myClasses(requireUser(req)));
  app.post('/me/classes/:id/accept', { config: student, schema: { tags, params: idParam, response: { 200: myClassesView } } }, (req) => organizations.acceptClass(requireUser(req), req.params.id));
  app.delete('/me/classes/:id', { config: student, schema: { tags, params: idParam, response: { 200: myClassesView } } }, (req) => organizations.leaveClass(requireUser(req), req.params.id));

  /* teachers */
  app.get('/me/organizations', { config: teacher, schema: { tags, response: { 200: myOrganizationsView } } }, (req) => organizations.myOrganizations(requireUser(req)));
  app.post('/me/organizations/:id/accept', { config: teacher, schema: { tags, params: idParam, response: { 200: myOrganizationsView } } }, (req) => organizations.accept(requireUser(req), req.params.id));
  app.delete('/me/organizations/:id', { config: teacher, schema: { tags, params: idParam, response: { 200: myOrganizationsView } } }, (req) => organizations.leave(requireUser(req), req.params.id));
};
