import { describe, expect, it } from 'vitest';
import { llmSettings } from '../src/db/schema.js';
import { TUTOR_CHAT_SYSTEM_PROMPT } from '../src/modules/tutoring/tutoring.prompts.js';
import { CHUNK_BYTES, memoryStore } from '../src/shared/storage.js';
import { inlineJobs } from '../src/shared/jobs.js';
import { createUser, db, fakeEmbedder, fakeProvider, fakeSpeech, login, makeApp, resetDbBeforeEach, welcome } from './helpers.js';

resetDbBeforeEach();

const part = (type: string, title: string) => welcome({
  type, title, content: `${title} content`, narration: 'n', question: null, options: null, correctOptionId: null, expectedAnswer: null,
  rubric: null, interactionRequired: false, hint: null, correctFeedback: null, incorrectFeedback: null, objectives: [], citations: [], visuals: [],
});
const plan = { title: 'Lesson', summary: 's', objectives: ['o'], durationMinutes: 10, parts: [part('introduction', 'Intro'), part('concept', 'Idea'), part('summary', 'Recap')] };
/** Smallest bytes that sniff as MP4 ("ftyp" at offset 4). */
const mp4 = (size: number) => {
  const b = Buffer.alloc(size, 7);
  b.write('ftypisom', 4, 'latin1');
  return b;
};

type Video = { id: string; partKey: string; status: string; receivedBytes: number; required: boolean; hasCaptions: boolean; chunkBytes?: number };
type Detail = { draft: { parts: { key: string; title: string }[] } | null; parts: { partKey: string }[] };
type View = { id: string; version: number; videoStage: boolean; part: { index: number; video: { id: string; required: boolean; completed: boolean; position: number } | null } | null; status: string };

async function setup() {
  const store = memoryStore();
  const queue = inlineJobs();
  const provider = fakeProvider('gemini-flash', { reply: (req) => (req.system === TUTOR_CHAT_SYSTEM_PROMPT ? '{}' : JSON.stringify(plan)) });
  const app = await makeApp({}, [provider, fakeProvider('gpt-sol', { ready: false })], queue, fakeEmbedder(), fakeSpeech(), store);
  await db.insert(llmSettings).values({ id: 1, activeModelKey: 'gemini-flash' });
  await createUser('teacher', 'teacher1');
  await createUser('teacher', 'teacher2');
  await createUser('student', 'student1');
  const t = await login(app, 'teacher1');
  const course = (await app.inject({ method: 'POST', url: '/api/v1/courses', headers: t, payload: { title: 'Physics', language: 'en', audience: { targetAudience: 'Grade 10' } } })).json<{ id: string }>();
  const lesson = (await app.inject({ method: 'POST', url: `/api/v1/courses/${course.id}/lessons`, headers: t, payload: { targetAudience: '', description: 'Teach inertia with a bus.' } })).json<{ id: string }>();
  await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/generate`, headers: t });
  await queue.idle();
  const detail = async () => (await app.inject({ method: 'GET', url: `/api/v1/lessons/${lesson.id}`, headers: t })).json<Detail>();
  const keys = (await detail()).draft?.parts.map((p) => p.key) ?? [];
  const begin = (body: object, h = t) => app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/videos`, headers: h, payload: body });
  const chunk = (id: string, offset: number, bytes: Buffer, h = t) =>
    app.inject({ method: 'PUT', url: `/api/v1/videos/${id}/chunks?offset=${offset}`, headers: { ...h, 'content-type': 'application/octet-stream' }, payload: bytes });
  /** Uploads a small video in one chunk and returns it. */
  const upload = async (partKey: string, extra: object = {}) => {
    const v = (await begin({ partKey, fileName: 'clip.mp4', sizeBytes: 64, ...extra })).json<Video>();
    return (await chunk(v.id, 0, mp4(64))).json<Video>();
  };
  return { app, t, store, lesson, keys, detail, begin, chunk, upload, login: (u: string) => login(app, u) };
}

describe('part videos', () => {
  it('uploads in resumable chunks, verifies the bytes, and streams ranges to the owner only', async () => {
    const { app, t, store, keys, begin, chunk, login: as } = await setup();
    const key = keys[0] ?? '';
    const size = CHUNK_BYTES + 100;
    const started = await begin({ partKey: key, fileName: 'lesson.mp4', sizeBytes: size, required: true });
    expect(started.statusCode).toBe(201);
    const v = started.json<Video>();
    expect(v).toMatchObject({ status: 'uploading', receivedBytes: 0, chunkBytes: CHUNK_BYTES });

    const bytes = mp4(size);
    expect((await chunk(v.id, CHUNK_BYTES, bytes.subarray(CHUNK_BYTES))).statusCode).toBe(409); // wrong offset
    expect((await chunk(v.id, 0, bytes.subarray(0, 10))).statusCode).toBe(422); // a middle chunk must be full size
    expect((await chunk(v.id, 0, bytes.subarray(0, CHUNK_BYTES))).json<Video>().receivedBytes).toBe(CHUNK_BYTES);
    // A retried chunk is idempotent.
    expect((await chunk(v.id, 0, bytes.subarray(0, CHUNK_BYTES))).json<Video>().receivedBytes).toBe(CHUNK_BYTES);
    // Another teacher can't see or touch it.
    const t2 = await as('teacher2');
    expect((await chunk(v.id, CHUNK_BYTES, bytes.subarray(CHUNK_BYTES), t2)).statusCode).toBe(404);
    const done = (await chunk(v.id, CHUNK_BYTES, bytes.subarray(CHUNK_BYTES))).json<Video>();
    expect(done).toMatchObject({ status: 'ready', receivedBytes: size, required: true });
    expect([...store.objects.values()][0]?.equals(bytes)).toBe(true);

    const ranged = await app.inject({ method: 'GET', url: `/api/v1/videos/${v.id}/stream`, headers: { ...t, range: 'bytes=4-11' } });
    expect(ranged.statusCode).toBe(206);
    expect(ranged.headers['content-range']).toBe(`bytes 4-11/${size}`);
    expect(ranged.headers['content-type']).toBe('video/mp4');
    expect(ranged.headers['x-content-type-options']).toBe('nosniff');
    expect(ranged.body).toBe('ftypisom');
    expect((await app.inject({ method: 'GET', url: `/api/v1/videos/${v.id}/stream`, headers: { ...t, range: `bytes=${size}-` } })).statusCode).toBe(416);

    for (const url of [`/api/v1/videos/${v.id}/stream`, `/api/v1/videos/${v.id}`]) {
      expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
      // Playback is open to members (a non-member student gets 404); managing videos is teacher-only (403).
      expect((await app.inject({ method: 'GET', url, headers: await as('student1') })).statusCode).toBe(url.endsWith('/stream') ? 404 : 403);
      const other = await app.inject({ method: 'GET', url, headers: t2 });
      expect(other.statusCode).toBe(404);
      expect(other.body).not.toContain('lesson.mp4');
    }
  });

  it('rejects files that are not videos, oversize uploads and unknown parts', async () => {
    const { begin, chunk, keys, store } = await setup();
    const v = (await begin({ partKey: keys[0], fileName: 'evil.mp4', sizeBytes: 16 })).json<Video>();
    expect((await chunk(v.id, 0, Buffer.from('<script>alert(1)'))).statusCode).toBe(415);
    expect(store.objects.size).toBe(0);
    expect((await begin({ partKey: keys[0], fileName: 'huge.mp4', sizeBytes: 600 * 1024 * 1024 })).statusCode).toBe(413);
    expect((await begin({ partKey: 'not-a-part', fileName: 'x.mp4', sizeBytes: 16 })).statusCode).toBe(404);
  });

  it('replaces a video, keeps captions and settings, and cleans up when the part goes', async () => {
    const { app, t, store, keys, upload, detail, lesson } = await setup();
    const first = await upload(keys[1] ?? '', { required: true });
    const bad = await app.inject({ method: 'PUT', url: `/api/v1/videos/${first.id}/captions`, headers: { ...t, 'content-type': 'text/vtt' }, payload: 'not captions' });
    expect(bad.statusCode).toBe(422);
    const cap = await app.inject({ method: 'PUT', url: `/api/v1/videos/${first.id}/captions`, headers: { ...t, 'content-type': 'text/vtt' }, payload: 'WEBVTT\n\n00:00.000 --> 00:01.000\nHello' });
    expect(cap.json<Video>().hasCaptions).toBe(true);

    const second = await upload(keys[1] ?? '');
    expect(second).toMatchObject({ required: true, hasCaptions: true });
    const list = (await app.inject({ method: 'GET', url: `/api/v1/lessons/${lesson.id}/videos`, headers: t })).json<{ items: Video[] }>();
    expect(list.items.map((x) => x.id)).toEqual([second.id]);
    expect(store.objects.size).toBe(1);
    expect((await app.inject({ method: 'GET', url: `/api/v1/videos/${second.id}/captions`, headers: t })).body).toContain('Hello');

    // Accepting keeps the part keys, so the video stays with its part.
    await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/draft/accept`, headers: t });
    expect((await detail()).parts.map((p) => p.partKey)).toEqual(keys);
    expect(store.objects.size).toBe(1);
    // Deleting the part deletes its video and file.
    const parts = (await app.inject({ method: 'GET', url: `/api/v1/lessons/${lesson.id}`, headers: t })).json<{ parts: { id: string }[] }>().parts;
    await app.inject({ method: 'DELETE', url: `/api/v1/parts/${parts[1]?.id ?? ''}`, headers: t });
    expect((await app.inject({ method: 'GET', url: `/api/v1/lessons/${lesson.id}/videos`, headers: t })).json<{ items: Video[] }>().items).toEqual([]);
    expect(store.objects.size).toBe(0);
  });

  it('shows the video after the part is understood; a required one must be watched or have failed to play', async () => {
    const { app, t, keys, lesson, upload } = await setup();
    const required = await upload(keys[0] ?? '', { required: true });
    await upload(keys[1] ?? '');
    const turn = async (v: View, action: string) =>
      app.inject({ method: 'POST', url: `/api/v1/learning-sessions/${v.id}/turns`, headers: t, payload: { turnId: `turn-${Math.random().toString(36).slice(2)}`, version: v.version, action } });
    const progress = (v: View, body: object) => app.inject({ method: 'POST', url: `/api/v1/learning-sessions/${v.id}/video`, headers: t, payload: body });

    let v = (await app.inject({ method: 'POST', url: '/api/v1/learning-sessions', headers: t, payload: { lessonId: lesson.id, source: 'draft' } })).json<View>();
    expect(v).toMatchObject({ videoStage: false, part: { index: 0, video: { id: required.id, required: true, completed: false } } });
    v = (await turn(v, 'understood')).json<View>();
    expect(v).toMatchObject({ videoStage: true, part: { index: 0 } });
    expect((await turn(v, 'video_skip')).statusCode).toBe(409);

    v = (await progress(v, { videoId: required.id, position: 3, duration: 10, event: 'progress' })).json<View>();
    expect(v.part?.video).toMatchObject({ position: 3, completed: false });
    expect((await progress(v, { videoId: '00000000-0000-4000-8000-000000000000', position: 1, duration: 10, event: 'progress' })).statusCode).toBe(404);
    v = (await progress(v, { videoId: required.id, position: 9.5, duration: 10, event: 'progress' })).json<View>();
    expect(v.part?.video?.completed).toBe(true);
    v = (await turn(v, 'video_continue')).json<View>();
    expect(v).toMatchObject({ videoStage: false, part: { index: 1 } });

    // Optional: can be skipped without watching.
    v = (await turn(v, 'understood')).json<View>();
    expect(v.videoStage).toBe(true);
    v = (await turn(v, 'video_skip')).json<View>();
    expect(v).toMatchObject({ videoStage: false, part: { index: 2, video: null } });

    // Another teacher can't report progress on this session.
    const t2 = await login(app, 'teacher2');
    expect((await app.inject({ method: 'POST', url: `/api/v1/learning-sessions/${v.id}/video`, headers: t2, payload: { videoId: required.id, position: 1, duration: 1, event: 'ended' } })).statusCode).toBe(404);
  });

  it('never blocks the lesson when a required video fails to play', async () => {
    const { app, t, keys, lesson, upload } = await setup();
    const video = await upload(keys[0] ?? '', { required: true });
    const turn = async (v: View, action: string) =>
      (await app.inject({ method: 'POST', url: `/api/v1/learning-sessions/${v.id}/turns`, headers: t, payload: { turnId: `turn-${Math.random().toString(36).slice(2)}`, version: v.version, action } })).json<View>();
    let v = (await app.inject({ method: 'POST', url: '/api/v1/learning-sessions', headers: t, payload: { lessonId: lesson.id, source: 'draft', part: 0 } })).json<View>();
    v = await turn(v, 'understood');
    v = (await app.inject({ method: 'POST', url: `/api/v1/learning-sessions/${v.id}/video`, headers: t, payload: { videoId: video.id, position: 0, duration: 0, event: 'failed' } })).json<View>();
    v = await turn(v, 'video_continue');
    expect(v.status).toBe('finished');
  });
});
