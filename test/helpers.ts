import { memoryStore, type ObjectStore } from '../src/shared/storage.js';
import { sql } from 'drizzle-orm';
import { afterAll, beforeEach } from 'vitest';
import { buildApp, type App } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { createDb } from '../src/db/client.js';
import { users } from '../src/db/schema.js';
import { EMBEDDING_DIMS } from '../src/db/schema.js';
import type { Embedder, LlmEvent, LlmProvider, LlmRequest, ModelKey, SpeechSynth } from '../src/modules/ai/llm.js';
import { SECTION_REVIEW_SYSTEM_PROMPT, SECTION_STORYLINE_SYSTEM_PROMPT } from '../src/modules/courses/section-generation-prompts.js';
import { inlineJobs, type JobQueue } from '../src/shared/jobs.js';
import { hashPassword } from '../src/modules/auth/password.js';
import { TEST_DATABASE_URL } from './global-setup.js';

export const { db, pool } = createDb(TEST_DATABASE_URL);
afterAll(() => pool.end());

/** Each test starts from empty tables. */
export function resetDbBeforeEach() {
  beforeEach(async () => {
    await db.execute(sql`truncate app.users, app.sessions, app.password_resets, app.audit_logs, app.llm_settings, app.ai_usage, app.conversations, app.messages, app.guest_quota, app.courses, app.course_sections, app.teaching_parts, app.jobs, app.course_documents, app.document_chunks, app.section_references, app.assessments, app.assessment_questions, app.prompt_hides, app.learning_sessions, app.learning_messages cascade`);
  });
}

export const FAKE_SECRET = 'sk-fake-secret-never-exposed';

/** Valid storyline used when a test does not care about the planning step. */
export const STORYLINE = JSON.stringify({ scenario: 'A bus stops suddenly', beats: [{ goal: 'Why passengers lurch', why: 'hook' }, { goal: 'Inertia', why: 'explain' }, { goal: 'Practice', why: 'apply' }], questions: [] });

/**
 * Fake LLM provider: deterministic, offline. Records requests for assertions.
 * Section generation also runs a storyline and a review step: unless a test sets `storyline` / `review`, they
 * get a valid storyline and an "ok" review and are recorded in `pipelineCalls`, so `calls` keeps the main requests.
 */
export function fakeProvider(
  key: ModelKey,
  opts: { ready?: boolean; reply?: string | ((req: LlmRequest) => string); truncated?: boolean; storyline?: string; review?: string } = {},
) {
  const calls: unknown[] = [];
  const pipelineCalls: LlmRequest[] = [];
  const provider: LlmProvider & { calls: unknown[]; pipelineCalls: LlmRequest[] } = {
    key,
    displayName: key === 'gemini-flash' ? 'Gemini Flash 3.8' : 'GPT Sol',
    provider: key === 'gemini-flash' ? 'gemini' : 'openai',
    modelId: opts.ready === false ? '' : `${key}-test-id`,
    calls,
    pipelineCalls,
    status: () => (opts.ready === false ? 'missing_credentials' : 'ready'),
    verify: async () => {},
    async *stream(req): AsyncIterable<LlmEvent> {
      let text: string;
      if (req.system === SECTION_STORYLINE_SYSTEM_PROMPT) {
        pipelineCalls.push(req);
        text = opts.storyline ?? STORYLINE;
      } else if (req.system === SECTION_REVIEW_SYSTEM_PROMPT) {
        pipelineCalls.push(req);
        text = opts.review ?? '{"ok":true,"issues":[]}';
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
export function fakeSpeech(opts: { ready?: boolean } = {}) {
  const calls: string[] = [];
  const speech: SpeechSynth & { calls: string[] } = {
    key: 'fake-tts',
    modelId: 'fake-tts-001',
    voice: 'Kore',
    calls,
    status: () => (opts.ready === false ? 'missing_model' : 'ready'),
    synthesize: async (text) => {
      calls.push(text);
      await Promise.resolve();
      return { wav: Buffer.concat([Buffer.from('RIFF'), Buffer.from(text)]), usage: { inputTokens: 10, outputTokens: 50 } };
    },
  };
  return speech;
}

export async function makeApp(overrides: Record<string, string> = {}, providers?: LlmProvider[], jobs: JobQueue = inlineJobs(), embedder: Embedder = fakeEmbedder(), speech: SpeechSynth = fakeSpeech(), store: ObjectStore = memoryStore()): Promise<App> {
  const env = loadEnv({ LOG_LEVEL: 'silent', NODE_ENV: 'test', CORS_ORIGINS: 'https://app.mo3alimi.test', GEMINI_API_KEY: FAKE_SECRET, ...overrides });
  const app = await buildApp(env, { db, llmProviders: providers ?? [fakeProvider('gemini-flash'), fakeProvider('gpt-sol', { ready: false })], jobs, embedder, speech, store });
  await app.ready();
  return app;
}

export async function createUser(role: 'admin' | 'teacher' | 'student', username: string, extra: Partial<typeof users.$inferInsert> = {}) {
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
