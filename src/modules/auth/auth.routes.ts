import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireUser } from '../../shared/http/access.js';
import { loginBody, password, profile, profileBody, publicUser, registerBody, sessionResponse } from './auth.schemas.js';
import type { AuthService } from './auth.service.js';

const anyRole = { roles: ['admin', 'teacher', 'student', 'organization'] as const };
// Brute-force protection: much stricter than the global limit.
const strict = { rateLimit: { max: 10, timeWindow: '1 minute' } };

export const authRoutes: FastifyPluginAsyncZod<{ auth: AuthService }> = async (app, { auth }) => {
  app.post(
    '/auth/register',
    { config: { access: 'public', ...strict }, schema: { tags: ['auth'], body: registerBody, response: { 201: sessionResponse } } },
    async (req, reply) => reply.code(201).send(await auth.register(req.body, req.ip)),
  );

  app.post(
    '/auth/login',
    { config: { access: 'public', ...strict }, schema: { tags: ['auth'], body: loginBody, response: { 200: sessionResponse } } },
    async (req) => auth.login(req.body.username, req.body.password, req.ip),
  );

  app.post(
    '/auth/logout',
    { config: { access: { ...anyRole, allowPendingPasswordChange: true } }, schema: { tags: ['auth'] } },
    async (req, reply) => {
      await auth.logout(requireUser(req).sessionId);
      return reply.code(204).send();
    },
  );

  // A one-minute, one-use ticket for the chat socket, fetched by the web server with the session and handed to the
  // browser, which never sees the session token itself.
  app.post(
    '/auth/socket-ticket',
    { config: { access: anyRole, rateLimit: { max: 20, timeWindow: '1 minute' } }, schema: { tags: ['auth'], response: { 201: z.object({ ticket: z.string() }) } } },
    async (req, reply) => reply.code(201).send({ ticket: await auth.socketTicket(requireUser(req).sessionId) }),
  );

  app.get(
    '/auth/me',
    { config: { access: { ...anyRole, allowPendingPasswordChange: true } }, schema: { tags: ['auth'], response: { 200: publicUser } } },
    (req) => requireUser(req),
  );

  app.get(
    '/auth/profile',
    { config: { access: anyRole }, schema: { tags: ['auth'], response: { 200: profile } } },
    async (req) => auth.profile(requireUser(req)),
  );

  app.patch(
    '/auth/profile',
    { config: { access: anyRole, ...strict }, schema: { tags: ['auth'], body: profileBody, response: { 200: profile } } },
    async (req) => auth.updateProfile(requireUser(req), req.body),
  );

  app.post(
    '/auth/password',
    {
      config: { access: { ...anyRole, allowPendingPasswordChange: true }, ...strict },
      schema: { tags: ['auth'], body: z.object({ currentPassword: z.string().min(1).max(128), newPassword: password }) },
    },
    async (req, reply) => {
      await auth.changePassword(requireUser(req), req.body.currentPassword, req.body.newPassword);
      return reply.code(204).send();
    },
  );

  app.post(
    '/auth/password-reset/request',
    { config: { access: 'public', rateLimit: { max: 5, timeWindow: '15 minutes' } }, schema: { tags: ['auth'], body: z.object({ email: z.email().trim().toLowerCase() }) } },
    async (req, reply) => {
      await auth.requestPasswordReset(req.body.email);
      return reply.code(202).send();
    },
  );

  app.post(
    '/auth/password-reset/confirm',
    { config: { access: 'public', ...strict }, schema: { tags: ['auth'], body: z.object({ token: z.string().min(20).max(200), newPassword: password }) } },
    async (req, reply) => {
      await auth.confirmPasswordReset(req.body.token, req.body.newPassword);
      return reply.code(204).send();
    },
  );
};
