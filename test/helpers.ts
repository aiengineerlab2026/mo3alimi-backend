import { memoryStore, type ObjectStore } from '../src/shared/storage.js';
import { sql } from 'drizzle-orm';
import { afterAll, beforeEach } from 'vitest';
import { buildApp, type App } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { createDb } from '../src/db/client.js';
import { users } from '../src/db/schema.js';
import { EMBEDDING_DIMS } from '../src/db/schema.js';
import { VoiceRejectedError, type Embedder, type LlmEvent, type LlmProvider, type ImageGen, type LlmRequest, type ModelKey, type SpeechSynth } from '../src/modules/ai/llm.js';
import { LESSON_REVIEW_SYSTEM_PROMPT, LESSON_STORYLINE_SYSTEM_PROMPT } from '../src/modules/courses/lesson-generation-prompts.js';
import { TITLE_SYSTEM } from '../src/modules/chat/chat.routes.js';
import { inlineJobs, type JobQueue } from '../src/shared/jobs.js';
import { memoryBlobs, type BlobStore } from '../src/shared/r2.js';
import { COURSE_IMAGE_KEY } from '../src/modules/courses/course-images.js';
import { hashPassword } from '../src/modules/auth/password.js';
import { TEST_DATABASE_URL } from './global-setup.js';

export const { db, pool } = createDb(TEST_DATABASE_URL);
afterAll(() => pool.end());

/** Each test starts from empty tables. */
export function resetDbBeforeEach() {
  beforeEach(async () => {
    await db.execute(sql`truncate app.users, app.sessions, app.password_resets, app.audit_logs, app.llm_settings, app.ai_usage, app.conversations, app.messages, app.guest_quota, app.courses, app.course_lessons, app.teaching_parts, app.jobs, app.course_documents, app.document_chunks, app.lesson_references, app.assessments, app.assessment_questions, app.prompt_hides, app.learning_sessions, app.learning_messages cascade`);
  });
}

export const FAKE_SECRET = 'sk-fake-secret-never-exposed';

/** Valid storyline used when a test does not care about the planning step. */
export const STORYLINE = JSON.stringify({ scenario: 'A bus stops suddenly', beats: [{ goal: 'Why passengers lurch', why: 'hook' }, { goal: 'Inertia', why: 'explain' }, { goal: 'Practice', why: 'apply' }], questions: [] });

/**
 * Fake LLM provider: deterministic, offline. Records requests for assertions.
 * Lesson generation also runs a storyline and a review step: unless a test sets `storyline` / `review`, they
 * get a valid storyline and an "ok" review and are recorded in `pipelineCalls`, so `calls` keeps the main requests.
 */
export function fakeProvider(
  key: ModelKey,
  opts: { ready?: boolean; reply?: string | ((req: LlmRequest) => string); truncated?: boolean; storyline?: string; review?: string } = {},
) {
  const calls: unknown[] = [];
  const pipelineCalls: LlmRequest[] = [];
  // Chat titles run beside the first reply; kept apart so `calls` stays the content requests tests look at.
  const titleCalls: LlmRequest[] = [];
  const provider: LlmProvider & { calls: unknown[]; pipelineCalls: LlmRequest[]; titleCalls: LlmRequest[] } = {
    key,
    displayName: key === 'gemini-flash' ? 'Gemini Flash 3.8' : 'GPT Sol',
    provider: key === 'gemini-flash' ? 'gemini' : 'openai',
    modelId: opts.ready === false ? '' : `${key}-test-id`,
    calls,
    pipelineCalls,
    titleCalls,
    status: () => (opts.ready === false ? 'missing_credentials' : 'ready'),
    verify: async () => {},
    async *stream(req): AsyncIterable<LlmEvent> {
      let text: string;
      if (req.system === LESSON_STORYLINE_SYSTEM_PROMPT) {
        pipelineCalls.push(req);
        text = opts.storyline ?? STORYLINE;
      } else if (req.system === LESSON_REVIEW_SYSTEM_PROMPT) {
        pipelineCalls.push(req);
        text = opts.review ?? '{"ok":true,"issues":[]}';
      } else if (req.system === TITLE_SYSTEM) {
        titleCalls.push(req);
        text = '{"title":"Chat about [S1] and maths"}';
      } else {
        calls.push(req);
        text = typeof opts.reply === 'function' ? opts.reply(req) : (opts.reply ?? `hello from ${key}`);
      }
      await Promise.resolve();
      yield { type: 'text', text };
      yield { type: 'done', usage: { inputTokens: 10, outputTokens: 5 }, truncated: opts.truncated ?? false };
    },
  };
  return provider;
}

/** Fake embedder: offline, deterministic (one dominant dimension per distinct word set). Records calls. */
export function fakeEmbedder() {
  const calls: { texts: string[]; task: string }[] = [];
  const vec = (t: string) => {
    const v = new Array<number>(EMBEDDING_DIMS).fill(0.01);
    for (const w of t.toLowerCase().split(/\W+/).filter(Boolean)) {
      let h = 0;
      for (const ch of w) h = (h * 31 + ch.charCodeAt(0)) % EMBEDDING_DIMS;
      v[h] = (v[h] ?? 0) + 1;
    }
    return v;
  };
  const embedder: Embedder & { calls: typeof calls } = {
    key: 'fake-embedding',
    modelId: 'fake-embedding-001',
    calls,
    status: () => 'ready',
    embed: async (texts, task) => {
      calls.push({ texts, task });
      await Promise.resolve();
      return texts.map(vec);
    },
  };
  return embedder;
}

/** Fake TTS: offline; returns a tiny WAV-shaped buffer per text. Records calls. */
export function fakeSpeech(opts: { ready?: boolean; reject?: boolean } = {}) {
  const calls: string[] = [];
  const voices: string[] = [];
  const deleted: string[] = [];
  const sources: Buffer[] = [];
  const speech: SpeechSynth & { calls: string[]; voices: string[]; deleted: string[]; sources: Buffer[] } = {
    key: 'fake-tts',
    modelId: 'fake-tts-001',
    voice: 'Kore',
    calls,
    status: () => (opts.ready === false ? 'missing_model' : 'ready'),
    voices,
    deleted,
    sources,
    synthesize: async (text, _signal, _language, voice) => {
      calls.push(voice ? `${voice}:${text}` : text);
      await Promise.resolve();
      return { wav: Buffer.concat([Buffer.from('RIFF'), Buffer.from(text)]), usage: { inputTokens: 10, outputTokens: 50 } };
    },
    createVoice: async (source) => {
      sources.push(source);
      await Promise.resolve();
      if (opts.reject) throw new VoiceRejectedError();
      const id = `voice_fake${voices.length + 1}`;
      voices.push(id);
      return id;
    },
    deleteVoice: async (id) => {
      await Promise.resolve();
      deleted.push(id);
    },
  };
  return speech;
}

/** Fake image model: a tiny PNG per prompt; records prompts. `ready: false` = not configured. */
export function fakeImage(opts: { ready?: boolean } = {}) {
  const prompts: string[] = [];
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da6300010000050001a5f645400000000049454e44ae426082', 'hex');
  const image: ImageGen & { prompts: string[] } = {
    key: 'fake-image',
    modelId: 'fake-image-001',
    prompts,
    status: () => (opts.ready === false ? 'missing_model' : 'ready'),
    generate: async (prompt) => {
      prompts.push(prompt);
      await Promise.resolve();
      return { bytes: png, usage: { inputTokens: 10, outputTokens: 100 } };
    },
  };
  return image;
}

export async function makeApp(overrides: Record<string, string> = {}, providers?: LlmProvider[], jobs: JobQueue = inlineJobs(), embedder: Embedder = fakeEmbedder(), speech: SpeechSynth = fakeSpeech(), store: ObjectStore = memoryStore(), image: ImageGen = fakeImage(), blobs: BlobStore = memoryBlobs(), courseBlobs: BlobStore = memoryBlobs(COURSE_IMAGE_KEY)): Promise<App> {
  const env = loadEnv({ LOG_LEVEL: 'silent', NODE_ENV: 'test', CORS_ORIGINS: 'https://app.mo3alimi.test', GEMINI_API_KEY: FAKE_SECRET, ...overrides });
  const app = await buildApp(env, { db, llmProviders: providers ?? [fakeProvider('gemini-flash'), fakeProvider('gpt-sol', { ready: false })], jobs, embedder, speech, store, image, blobs, courseBlobs });
  await app.ready();
  return app;
}

export async function createUser(role: 'admin' | 'teacher' | 'student' | 'organization', username: string, extra: Partial<typeof users.$inferInsert> = {}) {
  const password = 'correct-horse-battery';
  await db.insert(users).values({ username, email: `${username}@example.test`, displayName: username, role, passwordHash: await hashPassword(password), ...extra });
  return { username, password };
}

export async function login(app: App, username: string, password = 'correct-horse-battery') {
  const res = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { username, password } });
  if (res.statusCode !== 200) throw new Error(`login failed: ${res.statusCode} ${res.body}`);
  return { authorization: `Bearer ${res.json<{ token: string }>().token}` };
}

/** Parses an SSE response body into events. */
export const sseEvents = (body: string) =>
  body
    .split('\n\n')
    .filter(Boolean)
    .map((block) => {
      const event = /^event: (.*)$/m.exec(block)?.[1] ?? '';
      const data = /^data: (.*)$/m.exec(block)?.[1] ?? 'null';
      return { event, data: JSON.parse(data) as Record<string, unknown> };
    });

/** Unwraps a value the test expects to exist (instead of `!`), failing loudly when it doesn't. */
export function got<T>(value: T | null | undefined): T {
  if (value == null) throw new Error('expected a value');
  return value;
}

/** Generated lessons must open by welcoming the learner by {{name}}: fixtures' introductions get the greeting appended (cue offsets stay valid). */
export const welcome = <P extends { type: string; content: string; narration: string }>(p: P): P =>
  p.type === 'introduction' && !p.content.includes('{{name}}') ? { ...p, content: `${p.content} Welcome, {{name}}.`, narration: `${p.narration} Welcome, {{name}}.` } : p;
