import { describe, expect, it } from 'vitest';
import { llmSettings } from '../src/db/schema.js';
import { inlineJobs, type JobQueue } from '../src/shared/jobs.js';
import { createUser, db, fakeProvider, login, makeApp, resetDbBeforeEach } from './helpers.js';

resetDbBeforeEach();

describe('lesson generation enqueue', () => {
  it('marks the lesson failed (not stuck generating) when the job cannot be queued', async () => {
    let down = false;
    const inner = inlineJobs();
    const queue: JobQueue = { ...inner, send: (name, data) => (down ? Promise.reject(new Error('queue down')) : inner.send(name, data)) };
    const app = await makeApp({}, [fakeProvider('gemini-flash')], queue);
    await db.insert(llmSettings).values({ id: 1, activeModelKey: 'gemini-flash' });
    await createUser('teacher', 'teacher1');
    const t = await login(app, 'teacher1');
    const course = (await app.inject({ method: 'POST', url: '/api/v1/courses', headers: t, payload: { title: 'Physics', language: 'en', audience: { targetAudience: 'Grade 10 students' } } })).json<{ id: string }>();
    const lesson = (await app.inject({ method: 'POST', url: `/api/v1/courses/${course.id}/lessons`, headers: t, payload: { targetAudience: 'Grade 9', description: 'Teach inertia with examples.' } })).json<{ id: string }>();
    down = true;
    expect((await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/generate`, headers: t })).statusCode).toBe(500);
    const view = (await app.inject({ url: `/api/v1/lessons/${lesson.id}`, headers: t })).json<{ lesson: { status: string; lastError: string | null } }>().lesson;
    expect(view.status).toBe('failed');
    expect(view.lastError).toBeTruthy();
  });
});
