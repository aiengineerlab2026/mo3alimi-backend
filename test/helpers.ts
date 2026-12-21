import { sql } from 'drizzle-orm';
import { afterAll, beforeEach } from 'vitest';
import { buildApp, type App } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { createDb } from '../src/db/client.js';
import { users } from '../src/db/schema.js';
import type { LlmEvent, LlmProvider, ModelKey } from '../src/modules/ai/llm.js';
import { hashPassword } from '../src/modules/auth/password.js';
import { TEST_DATABASE_URL } from './global-setup.js';

export const { db, pool } = createDb(TEST_DATABASE_URL);
afterAll(() => pool.end());

/** Each test starts from empty tables. */
export function resetDbBeforeEach() {
  beforeEach(async () => {
    await db.execute(sql`truncate app.users, app.sessions, app.password_resets, app.audit_logs, app.llm_settings, app.ai_usage, app.conversations, app.messages, app.guest_quota cascade`);
  });
}

export const FAKE_SECRET = 'sk-fake-secret-never-exposed';

/** Fake LLM provider: deterministic, offline. Records the last request for assertions. */
export function fakeProvider(key: ModelKey, opts: { ready?: boolean; reply?: string } = {}) {
  const calls: unknown[] = [];
  const provider: LlmProvider & { calls: unknown[] } = {
    key,
    displayName: key === 'gemini-flash' ? 'Gemini Flash 3.5' : 'GPT Sol',
    provider: key === 'gemini-flash' ? 'gemini' : 'openai',
    modelId: opts.ready === false ? '' : `${key}-test-id`,
    calls,
    status: () => (opts.ready === false ? 'missing_credentials' : 'ready'),
    verify: async () => {},
    async *stream(req): AsyncIterable<LlmEvent> {
      calls.push(req);
      await Promise.resolve();
      yield { type: 'text', text: opts.reply ?? `hello from ${key}` };
      yield { type: 'done', usage: { inputTokens: 10, outputTokens: 5 } };
    },
  };
  return provider;
}

export async function makeApp(overrides: Record<string, string> = {}, providers?: LlmProvider[]): Promise<App> {
  const env = loadEnv({ LOG_LEVEL: 'silent', NODE_ENV: 'test', CORS_ORIGINS: 'https://app.mo3alimi.test', GEMINI_API_KEY: FAKE_SECRET, ...overrides });
  const app = await buildApp(env, { db, llmProviders: providers ?? [fakeProvider('gemini-flash'), fakeProvider('gpt-sol', { ready: false })] });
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
