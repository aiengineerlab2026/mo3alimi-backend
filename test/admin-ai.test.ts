import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { aiUsage, auditLogs, llmSettings } from '../src/db/schema.js';
import { jobsSchema } from '../src/shared/jobs.js';
import { FAKE_SECRET, createUser, db, fakeProvider, fakeSpeech, login, makeApp, resetDbBeforeEach, sseEvents } from './helpers.js';

resetDbBeforeEach();

async function setup() {
  await createUser('admin', 'root');
  await createUser('teacher', 'nour');
  await createUser('student', 'sara');
  const gemini = fakeProvider('gemini-flash');
  const gpt = fakeProvider('gpt-sol');
  const app = await makeApp({}, [gemini, gpt]);
  return { app, gemini, gpt, admin: await login(app, 'root'), teacher: await login(app, 'nour'), student: await login(app, 'sara') };
}

const chat = async (app: Awaited<ReturnType<typeof setup>>['app'], headers: Record<string, string>, content = 'hi') => {
  const c = await app.inject({ method: 'POST', url: '/api/v1/conversations', headers });
  const id = c.json<{ id: string }>().id;
  return { id, res: await app.inject({ method: 'POST', url: `/api/v1/conversations/${id}/messages`, headers, payload: { content } }) };
};

describe('admin restrictions', () => {
  it('denies teachers and students every admin endpoint', async () => {
    const { app, teacher, student } = await setup();
    for (const headers of [teacher, student]) {
      for (const [method, url] of [['GET', '/api/v1/admin/users'], ['GET', '/api/v1/admin/ai/models'], ['PUT', '/api/v1/admin/ai/active-model'], ['GET', '/api/v1/admin/audit-logs'], ['GET', '/api/v1/admin/ai/voice'], ['PUT', '/api/v1/admin/ai/voice']] as const) {
        expect((await app.inject({ method, url, headers, payload: { key: 'gemini-flash', engine: 'browser' } })).statusCode).toBe(403);
      }
    }
    await app.close();
  });

  it('cannot escalate a user to admin', async () => {
    const { app, admin } = await setup();
    const list = (await app.inject({ url: '/api/v1/admin/users?role=student', headers: admin })).json<{ items: { id: string }[] }>();
    const res = await app.inject({ method: 'PATCH', url: `/api/v1/admin/users/${list.items[0]?.id ?? ''}`, headers: admin, payload: { role: 'admin' } });
    expect(res.statusCode).toBe(400);
    await app.close();
  });
});

describe('LLM configuration', () => {
  it('reports AI not configured until a model is activated (no silent fallback)', async () => {
    const { app, teacher } = await setup();
    const { res } = await chat(app, teacher);
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('AI_NOT_CONFIGURED');
    await app.close();
  });

  it('does not treat a selected model as usable when this server has no credentials for it', async () => {
    await createUser('admin', 'root');
    await createUser('teacher', 'nour');
    await db.insert(llmSettings).values({ id: 1, activeModelKey: 'gpt-sol' });
    const app = await makeApp(); // default: gpt-sol has no credentials on this process
    const teacher = await login(app, 'nour');
    const { res } = await chat(app, teacher);
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('AI_MISSING_CREDENTIALS');
    await app.close();
  });

  it('refuses to activate a model with missing credentials', async () => {
    await createUser('admin', 'root');
    const app = await makeApp(); // default: gpt-sol has no credentials
    const admin = await login(app, 'root');
    const test = await app.inject({ method: 'POST', url: '/api/v1/admin/ai/models/gpt-sol/test', headers: admin });
    expect(test.json()).toMatchObject({ ok: false, code: 'MISSING_CREDENTIALS' });
    const act = await app.inject({ method: 'PUT', url: '/api/v1/admin/ai/active-model', headers: admin, payload: { key: 'gpt-sol' } });
    expect(act.statusCode).toBe(409);
    await app.close();
  });

  it('login → test → activate → new requests use the selected model, and switching applies without restart', async () => {
    const { app, admin, teacher, gemini, gpt } = await setup();
    expect((await app.inject({ method: 'POST', url: '/api/v1/admin/ai/models/gemini-flash/test', headers: admin })).json().ok).toBe(true);
    await app.inject({ method: 'PUT', url: '/api/v1/admin/ai/active-model', headers: admin, payload: { key: 'gemini-flash' } });

    const first = sseEvents((await chat(app, teacher)).res.body);
    expect(first.find((e) => e.event === 'delta')?.data.text).toBe('hello from gemini-flash');
    expect(first.find((e) => e.event === 'done')?.data.model).toBe('Gemini Flash 3.8');

    await app.inject({ method: 'PUT', url: '/api/v1/admin/ai/active-model', headers: admin, payload: { key: 'gpt-sol' } });
    const second = sseEvents((await chat(app, teacher)).res.body);
    expect(second.find((e) => e.event === 'done')?.data.model).toBe('GPT Sol');
    expect(gemini.calls).toHaveLength(1);
    expect(gpt.calls).toHaveLength(1);

    const usage = await db.select().from(aiUsage);
    expect(usage.filter((u) => u.feature === 'chat').map((u) => u.modelKey).sort()).toEqual(['gemini-flash', 'gpt-sol']);
    const summary = await app.inject({ url: '/api/v1/admin/ai/usage', headers: admin });
    expect(summary.json<{ byModel: { feature: string }[] }>().byModel.filter((r) => r.feature === 'chat')).toHaveLength(2);
    await app.close();
  });

  it('never exposes API credentials in admin responses or prompts', async () => {
    const { app, admin, teacher, gemini } = await setup();
    const models = await app.inject({ url: '/api/v1/admin/ai/models', headers: admin });
    expect(models.body).not.toContain(FAKE_SECRET);
    await app.inject({ method: 'PUT', url: '/api/v1/admin/ai/active-model', headers: admin, payload: { key: 'gemini-flash' } });
    await chat(app, teacher);
    expect(JSON.stringify(gemini.calls)).not.toContain(FAKE_SECRET);
    await app.close();
  });

  it('enforces the per-user daily AI quota', async () => {
    await createUser('admin', 'root');
    await createUser('teacher', 'nour');
    const app = await makeApp({ AI_DAILY_TOKENS_PER_USER: '20' }, [fakeProvider('gemini-flash'), fakeProvider('gpt-sol')]);
    const admin = await login(app, 'root');
    const teacher = await login(app, 'nour');
    await app.inject({ method: 'PUT', url: '/api/v1/admin/ai/active-model', headers: admin, payload: { key: 'gemini-flash' } });
    await chat(app, teacher); // 15 tokens
    await chat(app, teacher); // 30 tokens -> over
    const third = sseEvents((await chat(app, teacher)).res.body);
    expect(third.find((e) => e.event === 'error')?.data.code).toBe('AI_QUOTA_EXCEEDED');
    await app.close();
  });
});

describe('conversation isolation', () => {
  it("hides another user's conversation (404), including writes", async () => {
    const { app, admin, teacher, student } = await setup();
    await app.inject({ method: 'PUT', url: '/api/v1/admin/ai/active-model', headers: admin, payload: { key: 'gemini-flash' } });
    const { id } = await chat(app, teacher, 'private plan');
    expect((await app.inject({ url: `/api/v1/conversations/${id}/messages`, headers: student })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/v1/conversations/${id}/messages`, headers: student, payload: { content: 'x' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/api/v1/conversations/${id}`, headers: student })).statusCode).toBe(404);
    const list = await app.inject({ url: '/api/v1/conversations', headers: student });
    expect(list.json().items).toEqual([]);
    const own = await app.inject({ url: `/api/v1/conversations/${id}/messages`, headers: teacher });
    expect(own.json<{ items: { role: string }[] }>().items.map((m) => m.role)).toEqual(['user', 'assistant']);
    await app.close();
  });

  it('lets an admin pick the narration voice: Gemini TTS by default, browser on request, audit-logged', async () => {
    const { app, admin } = await setup();
    const voice = () => app.inject({ method: 'GET', url: '/api/v1/admin/ai/voice', headers: admin });
    expect((await voice()).json()).toMatchObject({ engine: 'gemini', gemini: { status: 'ready' } });
    const res = await app.inject({ method: 'PUT', url: '/api/v1/admin/ai/voice', headers: admin, payload: { engine: 'browser' } });
    expect(res.json()).toMatchObject({ engine: 'browser' });
    expect((await voice()).json<{ engine: string }>().engine).toBe('browser');
    expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'ai.voice_engine_changed'))).toHaveLength(1);
    expect((await app.inject({ method: 'PUT', url: '/api/v1/admin/ai/voice', headers: admin, payload: { engine: 'robot' } })).statusCode).toBe(400);
    expect(JSON.stringify((await voice()).json())).not.toContain(FAKE_SECRET);
    await app.close();
  });

  it('refuses Gemini TTS when the server has no TTS model configured', async () => {
    await createUser('admin', 'root');
    const app = await makeApp({}, undefined, undefined, undefined, fakeSpeech({ ready: false }));
    const admin = await login(app, 'root');
    expect((await app.inject({ method: 'PUT', url: '/api/v1/admin/ai/voice', headers: admin, payload: { engine: 'gemini' } })).statusCode).toBe(409);
    await app.close();
  });
});

describe('job queue isolation', () => {
  it('uses a separate schema in development so local workers do not take hosted jobs', () => {
    expect(jobsSchema('development')).toBe('pgboss_dev');
    expect(jobsSchema('production')).toBe('pgboss');
    expect(jobsSchema('test')).toBe('pgboss');
  });
});
