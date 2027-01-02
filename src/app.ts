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
import type { Embedder, ImageGen, LlmProvider, SpeechSynth } from './modules/ai/llm.js';
import { adminRoutes } from './modules/admin/admin.routes.js';
import { authRoutes } from './modules/auth/auth.routes.js';
import { createAuthService } from './modules/auth/auth.service.js';
import { chatReplier, chatRoutes } from './modules/chat/chat.routes.js';
import { attachChatSocket } from './modules/chat/chat.socket.js';
import { assessmentsRoutes } from './modules/assessments/assessments.routes.js';
import { generateAssessmentBody } from './modules/assessments/assessments.schemas.js';
import { ASSESSMENT_JOB, createAssessmentsService } from './modules/assessments/assessments.service.js';
import { coursesRoutes } from './modules/courses/courses.routes.js';
import { videosRoutes } from './modules/courses/videos.routes.js';
import { communityRoutes } from './modules/courses/community.routes.js';
import { examsRoutes } from './modules/exams/exams.routes.js';
import { createExamsService, EXAM_GENERATE_JOB, EXAM_GRADE_JOB } from './modules/exams/exams.service.js';
import { exercisesRoutes } from './modules/exercises/exercises.routes.js';
import { createExercisesService, EXERCISE_JOB } from './modules/exercises/exercises.service.js';
import { messagesRoutes } from './modules/messages/messages.routes.js';
import { createMessagesService } from './modules/messages/messages.service.js';
import { organizationsRoutes } from './modules/organizations/organizations.routes.js';
import { createOrganizationsService } from './modules/organizations/organizations.service.js';
import { notificationsRoutes } from './modules/notifications/notifications.routes.js';
import { createCommunityService } from './modules/courses/community.service.js';
import { createVideosService } from './modules/courses/videos.service.js';
import { localStore, supabaseStore, type ObjectStore } from './shared/storage.js';
import { tutoringRoutes } from './modules/tutoring/tutoring.routes.js';
import { createTutoringService } from './modules/tutoring/tutoring.service.js';
import { BANNER_JOB, createCoursesService, EXTRACT_JOB, GENERATE_JOB, IMAGES_JOB, LOGO_JOB, REVOICE_JOB, SPEECH_JOB } from './modules/courses/courses.service.js';
import { r2Store, type BlobStore } from './shared/r2.js';
import { COURSE_IMAGE_KEY, courseImageFiles } from './modules/courses/course-images.js';
import { guestRoutes } from './modules/guest/guest.routes.js';
import { healthRoutes } from './modules/health/health.routes.js';
import { promptsRoutes } from './modules/prompts/prompts.routes.js';
import { voiceRoutes } from './modules/ai/voice.routes.js';
import { createPromptsService } from './modules/prompts/prompts.service.js';
import { enforceRouteAccess } from './shared/http/access.js';
import { jobsSchema, pgBossJobs, type JobQueue } from './shared/jobs.js';
import { errorHandler, notFoundHandler } from './shared/http/errors.js';

export interface AppDeps {
  db?: Db; // tests inject the test database
  llmProviders?: LlmProvider[]; // tests inject fake providers
  embedder?: Embedder;
  speech?: SpeechSynth;
  /** Narration clip storage (tests use memoryStore()). */
  blobs?: BlobStore;
  /** Course image storage (tests use memoryBlobs(COURSE_IMAGE_KEY)). */
  courseBlobs?: BlobStore;
  image?: ImageGen; // tests inject a fake image model
  jobs?: JobQueue; // tests inject an inline runner
  store?: ObjectStore; // tests inject memoryStore()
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
  const ai = createAiService(db, env, deps.llmProviders, deps.embedder, deps.speech, deps.image, deps.blobs);
  let queue = deps.jobs;
  if (!queue) {
    const boss = pgBossJobs(env.DATABASE_URL, app.log, jobsSchema(env.NODE_ENV));
    queue = boss;
    app.addHook('onClose', () => boss.stop());
  }
  // Late-bound: the assessments module depends on courses, and courses asks it for the creation-time assessment.
  const store =
    deps.store ??
    ((env.MEDIA_STORAGE ?? (env.NODE_ENV === 'production' ? 'supabase' : 'local')) === 'supabase' ? supabaseStore(env.SUPABASE_URL, env.SUPABASE_SECRET_KEY, env.MEDIA_BUCKET) : localStore(env.MEDIA_LOCAL_DIR));
  const videos = createVideosService(db, store, env.MEDIA_MAX_VIDEO_MB * 1024 * 1024);
  const late: { assessments?: ReturnType<typeof createAssessmentsService> } = {};
  // Course logos and banners (uploaded or AI-drawn) live in the R2 `courses` bucket.
  const courseImages = courseImageFiles(db, deps.courseBlobs ?? r2Store(env.R2_COURSES_S3_URL.endpoint, env.R2_COURSES_S3_URL.bucket, env.R2_ACCESS_KEY_ID, env.R2_SECRET_ACCESS_KEY, 30_000, COURSE_IMAGE_KEY), env.R2_COURSES_PUBLIC_URL);
  const courses = createCoursesService(db, ai, queue, courseImages, async (owner, lessonId, lessonPlan) => {
    if (!late.assessments) throw new Error('assessments service not ready');
    return late.assessments.requestGeneration(owner, lessonId, generateAssessmentBody.parse({}), `lesson-assessment-${lessonId}`, lessonPlan);
  }, videos);
  await queue.register(GENERATE_JOB, ({ id }) => courses.runGeneration(id));
  await queue.register(EXTRACT_JOB, ({ id }) => courses.runExtraction(id));
  await queue.register(SPEECH_JOB, ({ id }) => courses.runSpeech(id));
  await queue.register(IMAGES_JOB, ({ id }) => courses.runImages(id));
  await queue.register(REVOICE_JOB, ({ id }) => courses.runRevoice(id));
  ai.hooks.narratorChanged = async (ids) => {
    for (const courseId of ids) await courses.revoiceCourse(courseId);
  };
  await queue.register(LOGO_JOB, ({ id }) => courses.runImage('logo', id));
  await queue.register(BANNER_JOB, ({ id }) => courses.runImage('banner', id));
  const assessments = (late.assessments = createAssessmentsService(db, ai, queue, courses));
  courses.hooks.courseSaved = (owner, courseId) => assessments.publishDrafts(owner, courseId);
  await queue.register(ASSESSMENT_JOB, ({ id }) => assessments.runGeneration(id));
  const exercises = createExercisesService(db, ai, queue, (user, courseId, query, k) => courses.retrieveForCourse(user, courseId, query, k));
  const tutoring = createTutoringService(db, ai, courses, videos, { start: (user, input) => exercises.practice(user, input), status: (user, ids) => exercises.practiceStatus(user, ids) });
  await queue.register(EXERCISE_JOB, ({ id }) => exercises.runGeneration(id));
  const exams = createExamsService(db, ai, queue, (user, courseId, documentIds, query) => courses.retrieveFromDocuments(user, courseId, documentIds, query));
  // The lesson assistant sees the teacher's own exams on the lesson (list is filtered by owner id; the role is unused there).
  courses.hooks.examsOfLesson = async (owner, lessonId) => (await exams.list({ id: owner.id, role: 'teacher' })).items.filter((e) => e.lessonId === lessonId);
  await queue.register(EXAM_GENERATE_JOB, ({ id }) => exams.runGeneration(id));
  await queue.register(EXAM_GRADE_JOB, ({ id }) => exams.runGrading(id));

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
  await app.register(chatRoutes, { prefix: '/api/v1', db, ai, courses, exercises });
  // The assistant chat over socket.io, on the same HTTP server (see chat.socket.ts for how it is secured).
  const io = attachChatSocket(app.server, { origins: env.CORS_ORIGINS, auth, replier: chatReplier({ db, ai, courses, exercises }), log: app.log });
  // Before the server closes (it waits for open connections); only the sockets, as io.close() would close the server too.
  app.addHook('preClose', () => {
    io.disconnectSockets(true);
  });
  await app.register(adminRoutes, { prefix: '/api/v1', db, ai });
  await app.register(guestRoutes, { prefix: '/api/v1', db, ai, env });
  await app.register(coursesRoutes, { prefix: '/api/v1', courses });
  await app.register(videosRoutes, { prefix: '/api/v1', videos, courses });
  await app.register(communityRoutes, { prefix: '/api/v1', community: createCommunityService(db, courseImages) });
  await app.register(exercisesRoutes, { prefix: '/api/v1', exercises });
  await app.register(examsRoutes, { prefix: '/api/v1', exams });
  await app.register(messagesRoutes, { prefix: '/api/v1', messages: createMessagesService(db) });
  await app.register(organizationsRoutes, { prefix: '/api/v1', organizations: createOrganizationsService(db) });
  await app.register(notificationsRoutes, { prefix: '/api/v1', db });
  await app.register(tutoringRoutes, { prefix: '/api/v1', tutoring });
  await app.register(assessmentsRoutes, { prefix: '/api/v1', assessments });
  await app.register(voiceRoutes, { prefix: '/api/v1', ai });
  await app.register(promptsRoutes, { prefix: '/api/v1', prompts: createPromptsService(db) });

  return app;
}

export type App = Awaited<ReturnType<typeof buildApp>>;
