import { describe, expect, it } from 'vitest';
import { llmSettings } from '../src/db/schema.js';
import type { LlmRequest } from '../src/modules/ai/llm.js';
import { createUser, db, fakeProvider, login, makeApp, resetDbBeforeEach } from './helpers.js';

resetDbBeforeEach();

async function setup() {
  const gemini = fakeProvider('gemini-flash');
  const app = await makeApp({}, [gemini, fakeProvider('gpt-sol', { ready: false })]);
  await db.insert(llmSettings).values({ id: 1, activeModelKey: 'gemini-flash' });
  await createUser('teacher', 'nour');
  await createUser('teacher', 'other');
  await createUser('student', 'sara');
  return { app, gemini, teacher: await login(app, 'nour'), other: await login(app, 'other'), student: await login(app, 'sara') };
}

async function chat(app: Awaited<ReturnType<typeof setup>>['app'], headers: Record<string, string>, content = 'What have I built?') {
  const c = await app.inject({ method: 'POST', url: '/api/v1/conversations', headers });
  const id = c.json<{ id: string }>().id;
  const res = await app.inject({ method: 'POST', url: `/api/v1/conversations/${id}/messages`, headers, payload: { content } });
  return { id, res };
}

const prompt = (gemini: ReturnType<typeof fakeProvider>) => gemini.calls.at(-1) as LlmRequest;

describe('teacher chat catalog', () => {
  it('sends this teacher’s courses and sections to the model, not another teacher’s', async () => {
    const { app, gemini, teacher, other } = await setup();
    const mine = (await app.inject({ method: 'POST', url: '/api/v1/courses', headers: teacher, payload: { title: 'Physics 10', language: 'en', description: 'Mechanics', audience: { targetAudience: 'Grade 10 students' } } })).json<{ id: string }>();
    await app.inject({
      method: 'POST',
      url: `/api/v1/courses/${mine.id}/sections`,
      headers: teacher,
      payload: { title: 'Inertia', targetAudience: 'Grade 10 students', description: 'Teach inertia with examples.' },
    });
    await app.inject({ method: 'POST', url: '/api/v1/courses', headers: other, payload: { title: 'Secret chemistry', language: 'en', audience: { targetAudience: 'Grade 10 students' } } });

    const { id } = await chat(app, teacher);
    const req = prompt(gemini);
    const blob = `${req.system}\n${req.messages.map((m) => m.content).join('\n')}`;
    expect(blob).toContain('<catalog>');
    expect(blob).toContain('Physics 10');
    expect(blob).toContain('Inertia');
    expect(blob).not.toContain('Secret chemistry');

    const stored = await app.inject({ url: `/api/v1/conversations/${id}/messages`, headers: teacher });
    const texts = stored.json<{ items: { content: string }[] }>().items.map((m) => m.content).join('\n');
    expect(texts).not.toContain('<catalog>');
    expect(texts).toContain('What have I built?');
    await app.close();
  });

  it('does not send a course catalog to students', async () => {
    const { app, gemini, student } = await setup();
    await chat(app, student, 'hello');
    const req = prompt(gemini);
    expect(req.messages.map((m) => m.content).join('\n')).not.toContain('<catalog>');
    expect(req.system).not.toContain('<catalog>');
    await app.close();
  });
});
