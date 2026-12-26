import { describe, expect, it } from 'vitest';
import { aiUsage, ttsAudio } from '../src/db/schema.js';
import { inlineJobs } from '../src/shared/jobs.js';
import { createUser, db, fakeEmbedder, fakeProvider, fakeSpeech, login, makeApp, resetDbBeforeEach } from './helpers.js';

resetDbBeforeEach();

async function setup(speech = fakeSpeech(), env: Record<string, string> = {}) {
  const app = await makeApp(env, [fakeProvider('gemini-flash'), fakeProvider('gpt-sol', { ready: false })], inlineJobs(), fakeEmbedder(), speech);
  await createUser('teacher', 'teacher1');
  const t = await login(app, 'teacher1');
  const course = (await app.inject({ method: 'POST', url: '/api/v1/courses', headers: t, payload: { title: 'فيزياء', language: 'ar', audience: { targetAudience: 'Grade 10 students' } } })).json<{ id: string }>();
  const lesson = (await app.inject({ method: 'POST', url: `/api/v1/courses/${course.id}/lessons`, headers: t, payload: { targetAudience: 'Grade 10', description: 'Inertia' } })).json<{ id: string }>();
  const say = (text: string, headers: Record<string, string> = t, id = lesson.id) => app.inject({ method: 'POST', url: `/api/v1/lessons/${id}/speech`, headers, payload: { text } });
  return { app, speech, t, course, lesson, say };
}

describe('narration speech', () => {
  it('returns WAV audio for on-demand text (tutor replies) without storing it', async () => {
    const { speech, say } = await setup();
    const first = await say('هل لاحظت أن جسمك يندفع للأمام؟');
    expect(first.statusCode).toBe(200);
    expect(first.headers['content-type']).toBe('audio/wav');
    expect(first.rawPayload.subarray(0, 4).toString()).toBe('RIFF');
    await say('هل لاحظت أن جسمك يندفع للأمام؟');
    expect(speech.calls).toHaveLength(2);
    expect(await db.select().from(ttsAudio)).toEqual([]);
    const usage = await db.select().from(aiUsage);
    expect(usage[0]).toMatchObject({ feature: 'narration', modelKey: 'fake-tts', outputTokens: 50, status: 'ok' });
  });

  it('401 without a session, 404 for a non-member student or another teacher’s lesson (no synthesis)', async () => {
    const { app, speech, say } = await setup();
    expect((await say('x', {})).statusCode).toBe(401);
    await createUser('student', 'student1');
    expect((await say('x', await login(app, 'student1'))).statusCode).toBe(404);
    await createUser('teacher', 'teacher2');
    const res = await say('x', await login(app, 'teacher2'));
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain('RIFF');
    expect(speech.calls).toHaveLength(0);
  });

  it('validates the text: empty and over 1500 characters are 400', async () => {
    const { say } = await setup();
    expect((await say('   ')).statusCode).toBe(400);
    expect((await say('ب'.repeat(1501))).statusCode).toBe(400);
  });

  it('503 AI_NOT_CONFIGURED when no TTS model is set', async () => {
    const { say } = await setup(fakeSpeech({ ready: false }));
    const res = await say('مرحبا');
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: { code: 'AI_NOT_CONFIGURED' } });
  });

  it('429 when the daily quota is used up, without calling the provider', async () => {
    const { speech, say } = await setup(fakeSpeech(), { AI_DAILY_TOKENS_PER_USER: '20' });
    expect((await say('أول')).statusCode).toBe(200); // 60 tokens recorded
    const res = await say('ثاني');
    expect(res.statusCode).toBe(429);
    expect(speech.calls).toEqual(['أول']);
  });
});
