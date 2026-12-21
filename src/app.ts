import { randomUUID } from 'node:crypto';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import Fastify from 'fastify';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import type { Env } from './config/env.js';
import { createDb, dbConfigFromEnv, type Db } from './db/client.js';
import { createAiService } from './modules/ai/ai.service.js';
import type { LlmProvider } from './modules/ai/llm.js';
import { adminRoutes } from './modules/admin/admin.routes.js';
import { authRoutes } from './modules/auth/auth.routes.js';
import { createAuthService } from './modules/auth/auth.service.js';
import { chatRoutes } from './modules/chat/chat.routes.js';
import { guestRoutes } from './modules/guest/guest.routes.js';
import { healthRoutes } from './modules/health/health.routes.js';
import { enforceRouteAccess } from './shared/http/access.js';
import { errorHandler, notFoundHandler } from './shared/http/errors.js';

export interface AppDeps {
  db?: Db; // tests inject the test database
  llmProviders?: LlmProvider[]; // tests inject fake providers
}

/** Composition root. Does not call ready()/listen() so tests can add routes. */
export async function buildApp(env: Env, deps: AppDeps = {}) {
  const app = Fastify({
    logger: {
      level: env.LOG_LEVEL,
      redact: {
        paths: [
          'req.headers.authorization',
          'req.headers.cookie',
          'res.headers["set-cookie"]',
          '*.password',
          '*.token',
          '*.accessToken',
          '*.refreshToken',
          '*.apiKey',
          '*.secret',
        ],
        censor: '[REDACTED]',
      },
    },
    trustProxy: env.TRUST_PROXY,
    bodyLimit: 1024 * 1024, // 1 MiB default; raise per route (e.g. uploads), never globally.
    requestTimeout: 30_000,
    connectionTimeout: 30_000,
    requestIdHeader: false, // don't trust client-supplied ids (log injection)
    genReqId: () => randomUUID(),
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler); // response schemas strip undeclared fields
  app.setErrorHandler(errorHandler);
  app.setNotFoundHandler(notFoundHandler);

  let db = deps.db;
  if (!db) {
    const created = createDb(dbConfigFromEnv(env));
    db = created.db;
    app.addHook('onClose', () => created.pool.end());
  }
  const auth = createAuthService(db, env, app.log);
  const ai = createAiService(db, env, deps.llmProviders);

  await app.register(helmet, {
    contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
    hsts: env.NODE_ENV === 'production' ? { maxAge: 15_552_000 } : false,
  });
  await app.register(cors, {
    origin: env.CORS_ORIGINS,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
  });
  // ponytail: in-memory store, per instance. Switch to the Redis store before running >1 instance.
  await app.register(rateLimit, { max: env.RATE_LIMIT_MAX, timeWindow: '1 minute' });
  await app.register(swagger, {
    openapi: { info: { title: 'Mo3alimi API', version: '0.1.0' } },
    transform: jsonSchemaTransform,
  });

  // After infrastructure plugins (CORS adds its own preflight route); applies to every route below.
  enforceRouteAccess(app, (token) => auth.authenticate(token));

  if (env.NODE_ENV !== 'production') {
    app.get('/openapi.json', { config: { access: 'public' }, schema: { hide: true } }, () => app.swagger());
  }

  await app.register(healthRoutes, { db });
  await app.register(authRoutes, { prefix: '/api/v1', auth });
  await app.register(chatRoutes, { prefix: '/api/v1', db, ai });
  await app.register(adminRoutes, { prefix: '/api/v1', db, ai });
  await app.register(guestRoutes, { prefix: '/api/v1', db, ai, env });

  return app;
}

export type App = Awaited<ReturnType<typeof buildApp>>;
