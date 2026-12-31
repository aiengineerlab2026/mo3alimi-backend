import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { llmSettings, ttsAudio } from '../src/db/schema.js';
import { inlineJobs } from '../src/shared/jobs.js';
import { memoryBlobs } from '../src/shared/r2.js';
import { memoryStore } from '../src/shared/storage.js';
import { createUser, db, fakeEmbedder, fakeImage, fakeProvider, fakeSpeech, login, makeApp, resetDbBeforeEach, welcome } from './helpers.js';

resetDbBeforeEach();

const part = (type: string, content: string) => welcome({ type, title: type, content, narration: 'n', question: null, options: null, correctOptionId: null, expectedAnswer: null, rubric: null, interactionRequired: false, hint: null, correctFeedback: null, incorrectFeedback: null, objectives: [], citations: [] });
const plan = (words: string) => JSON.stringify({ title: 'T', summary: 's', objectives: ['o'], durationMinutes: 20, suggestedAssessments: [], parts: [part('introduction', `${words} inertia keeps objects moving, part one.`), part('concept', `${words} inertia keeps objects moving, part two.`), part('summary', `${words} inertia keeps objects moving, part three.`)] });

async function setup() {
  let reply = plan('Old');
  const speech = fakeSpeech();
  const blobs = memoryBlobs();
  const queue = inlineJobs();
  const app = await makeApp({}, [fakeProvider('gemini-flash', { reply: () => reply }), fakeProvider('gpt-sol', { ready: false })], queue, fakeEmbedder(), speech, memoryStore(), fakeImage(), blobs);
  await db.insert(llmSettings).values({ id: 1, activeModelKey: 'gemini-flash' });
  await createUser('teacher', 'teacher1');
  const t = await login(app, 'teacher1');
  const course = (await app.inject({ method: 'POST', url: '/api/v1/courses', headers: t, payload: { title: 'Physics', language: 'en', audience: { targetAudience: 'Grade 10' } } })).json<{ id: string }>();
  const lesson = (await app.inject({ method: 'POST', url: `/api/v1/courses/${course.id}/lessons`, headers: t, payload: { description: 'Teach inertia to grade 10.' } })).json<{ id: string }>();
  const generate = async (words: string) => {
    reply = plan(words);
    await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/generate`, headers: t });
    await queue.idle();
  };
  return { app, t, speech, blobs, course, lesson, generate };
}

describe('lesson narration clips', () => {
  it('narrates every part after generation, stores the clips in object storage, and the player gets them from there', async () => {
    const { app, t, speech, blobs, course, lesson, generate } = await setup();
    await generate('Old');
    expect(speech.calls).toEqual(expect.arrayContaining(['Old inertia keeps objects moving, part two.', 'Old inertia keeps objects moving, part three.']));
    // The introduction greets the learner by name, so it is spoken per learner on demand, not stored.
    expect(speech.calls.some((c) => c.includes('part one'))).toBe(false);
    const rows = await db.select().from(ttsAudio).where(eq(ttsAudio.lessonId, lesson.id));
    expect(rows).toHaveLength(speech.calls.length);
    expect(rows.every((r) => r.audio === null && r.storageKey?.startsWith(`${course.id}/${lesson.id}/`))).toBe(true);
    expect(blobs.keys().sort()).toEqual(rows.map((r) => r.storageKey).sort());

    const calls = speech.calls.length;
    const res = await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/speech`, headers: t, payload: { text: 'Old inertia keeps objects moving, part two.' } });
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.toString()).toBe('RIFFOld inertia keeps objects moving, part two.');
    expect(speech.calls).toHaveLength(calls); // served from storage, not synthesised again
  });

  it('regenerating replaces the old clips: old objects and rows are deleted', async () => {
    const { blobs, lesson, generate } = await setup();
    await generate('Old');
    const before = blobs.keys();
    await generate('New');
    const rows = await db.select({ key: ttsAudio.storageKey }).from(ttsAudio).where(eq(ttsAudio.lessonId, lesson.id));
    expect(rows).toHaveLength(2);
    expect(blobs.keys().some((k) => before.includes(k))).toBe(false);
    expect(blobs.keys().sort()).toEqual(rows.map((r) => r.key).sort());
  });

  it('deleting the lesson or course removes its clip objects', async () => {
    const { app, t, blobs, course, lesson, generate } = await setup();
    await generate('Old');
    expect(blobs.keys().length).toBeGreaterThan(0);
    expect((await app.inject({ method: 'DELETE', url: `/api/v1/lessons/${lesson.id}`, headers: t })).statusCode).toBe(204);
    expect(blobs.keys()).toEqual([]);
    expect(await db.select().from(ttsAudio)).toEqual([]);
    expect((await app.inject({ method: 'DELETE', url: `/api/v1/courses/${course.id}`, headers: t })).statusCode).toBe(204);
  });

  it('object storage being down does not block deleting the lesson', async () => {
    const { app, t, blobs, lesson, generate } = await setup();
    await generate('Old');
    blobs.remove = () => Promise.reject(new Error('fetch failed'));
    expect((await app.inject({ method: 'DELETE', url: `/api/v1/lessons/${lesson.id}`, headers: t })).statusCode).toBe(204);
    expect(await db.select().from(ttsAudio)).toEqual([]);
  });
});
