import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { auditLogs, voiceProfiles } from '../src/db/schema.js';
import { wavFromPcm } from '../src/modules/ai/providers/gemini.js';
import { wavInfo } from '../src/modules/ai/wav.js';
import { inlineJobs } from '../src/shared/jobs.js';
import { createUser, db, fakeEmbedder, fakeProvider, fakeSpeech, login, makeApp, resetDbBeforeEach } from './helpers.js';

resetDbBeforeEach();

/** Silent mono 16-bit WAV of `seconds` at 24 kHz, as base64. */
const wav = (seconds: number, rate = 24000) => wavFromPcm(Buffer.alloc(Math.round(seconds * rate) * 2), rate).toString('base64');
const clips = { source: wav(12), consent: wav(5), consentLocale: 'en-US' };

async function setup(speech = fakeSpeech()) {
  const app = await makeApp({}, [fakeProvider('gemini-flash')], inlineJobs(), fakeEmbedder(), speech);
  await createUser('teacher', 'teacher1');
  const t = await login(app, 'teacher1');
  const put = (payload: object = clips, headers: Record<string, string> = t) => app.inject({ method: 'PUT', url: '/api/v1/voice', headers, payload });
  return { app, speech, t, put };
}

describe('teacher voice cloning', () => {
  it('401 without a session and 403 for students: minors never record a voice', async () => {
    const { app, speech, put } = await setup();
    expect((await put(clips, {})).statusCode).toBe(401);
    await createUser('student', 'student1');
    const s = await login(app, 'student1');
    expect((await put(clips, s)).statusCode).toBe(403);
    expect((await app.inject({ url: '/api/v1/voice', headers: s })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/v1/voice/preview', headers: s, payload: { language: 'en' } })).statusCode).toBe(403);
    expect(speech.voices).toHaveLength(0);
  });

  it('rejects non-WAV, stereo and out-of-range lengths before calling the provider', async () => {
    const { speech, put } = await setup();
    expect((await put({ ...clips, source: Buffer.from('not audio at all, just text').toString('base64') })).json().error.code).toBe('VOICE_BAD_AUDIO');
    const stereo = wavFromPcm(Buffer.alloc(24000 * 4 * 12), 24000);
    stereo.writeUInt16LE(2, 22);
    expect((await put({ ...clips, source: stereo.toString('base64') })).json().error.code).toBe('VOICE_BAD_AUDIO');
    expect((await put({ ...clips, source: wav(3) })).json().error.code).toBe('VOICE_BAD_LENGTH');
    expect((await put({ ...clips, source: wav(45) })).json().error.code).toBe('VOICE_BAD_LENGTH');
    expect((await put({ ...clips, consentLocale: 'fr-FR' })).statusCode).toBe(400);
    expect(speech.voices).toHaveLength(0);
  });

  it('accepts a consent-only recording shorter than 10 s as the voice sample', async () => {
    const { speech, put } = await setup();
    const res = await put({ ...clips, source: clips.consent });
    expect(res.statusCode).toBe(200);
    expect(speech.voices).toHaveLength(1);
    expect(wavInfo(speech.sources[0] ?? Buffer.alloc(0))?.seconds).toBeGreaterThanOrEqual(10);
  });

  it('clones, keeps only the provider id (no audio), and narrates the owner’s courses in that voice', async () => {
    const { app, speech, t, put } = await setup();
    expect((await app.inject({ url: '/api/v1/voice', headers: t })).json()).toEqual({ available: true, voice: null });
    const res = await put();
    expect(res.statusCode).toBe(200);
    expect(res.json().voice.createdAt).toEqual(expect.any(String));
    const rows = await db.select().from(voiceProfiles);
    expect(rows).toMatchObject([{ providerVoiceId: 'voice_fake1', consentLocale: 'en-US' }]);
    expect(res.body).not.toContain('voice_fake1'); // the provider id never reaches the browser
    const [log] = await db.select().from(auditLogs).where(eq(auditLogs.action, 'voice.cloned'));
    expect(JSON.stringify(log?.metadata)).not.toMatch(/[A-Za-z0-9+/]{200}/);

    const course = (await app.inject({ method: 'POST', url: '/api/v1/courses', headers: t, payload: { title: 'Physics', language: 'en', audience: { targetAudience: 'Grade 10 students' } } })).json<{ id: string }>();
    const section = (await app.inject({ method: 'POST', url: `/api/v1/courses/${course.id}/sections`, headers: t, payload: { targetAudience: 'Grade 10', description: 'Inertia' } })).json<{ id: string }>();
    expect((await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/speech`, headers: t, payload: { text: 'Inertia keeps you moving.' } })).statusCode).toBe(200);
    expect(speech.calls).toEqual(['voice_fake1:Inertia keeps you moving.']);

    const preview = await app.inject({ method: 'POST', url: '/api/v1/voice/preview', headers: t, payload: { language: 'ar' } });
    expect(preview.headers['content-type']).toBe('audio/wav');
    expect(speech.calls.at(-1)).toBe('voice_fake1:مرحبًا، كيف حالك؟');
  });

  it('falls back to the server Gemini voice when the cloned voice fails, without caching it as the clone', async () => {
    const speech = fakeSpeech();
    const { app, t, put } = await setup(speech);
    await put();
    const real = speech.synthesize.bind(speech);
    speech.synthesize = async (text, signal, language, voice, accent) => {
      if (voice?.startsWith('voice_')) throw new Error('clone down');
      return real(text, signal, language, voice, accent);
    };
    const course = (await app.inject({ method: 'POST', url: '/api/v1/courses', headers: t, payload: { title: 'Physics', language: 'en', audience: { targetAudience: 'Grade 10 students' } } })).json<{ id: string }>();
    const section = (await app.inject({ method: 'POST', url: `/api/v1/courses/${course.id}/sections`, headers: t, payload: { targetAudience: 'Grade 10', description: 'Inertia' } })).json<{ id: string }>();
    const say = () => app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/speech`, headers: t, payload: { text: 'Hi.' } });
    const res = await say();
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('audio/wav');
    expect(speech.calls).toEqual(['Hi.']);
    speech.synthesize = real; // clone recovered: the next request uses it, not a cached fallback clip
    await say();
    expect(speech.calls.at(-1)).toBe('voice_fake1:Hi.');
  });

  it('another teacher never gets someone else’s voice', async () => {
    const { app, speech, put } = await setup();
    await put();
    await createUser('teacher', 'teacher2');
    const t2 = await login(app, 'teacher2');
    expect((await app.inject({ url: '/api/v1/voice', headers: t2 })).json().voice).toBeNull();
    expect((await app.inject({ method: 'POST', url: '/api/v1/voice/preview', headers: t2, payload: { language: 'en' } })).statusCode).toBe(404);
    const course = (await app.inject({ method: 'POST', url: '/api/v1/courses', headers: t2, payload: { title: 'Chem', language: 'en', audience: { targetAudience: 'Grade 10 students' } } })).json<{ id: string }>();
    const section = (await app.inject({ method: 'POST', url: `/api/v1/courses/${course.id}/sections`, headers: t2, payload: { targetAudience: 'Grade 10', description: 'Atoms' } })).json<{ id: string }>();
    await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/speech`, headers: t2, payload: { text: 'Atoms.' } });
    expect(speech.calls).toEqual(['Atoms.']);
  });

  it('re-recording replaces the voice and deletes the old one at the provider; delete removes it everywhere', async () => {
    const { app, speech, t, put } = await setup();
    await put();
    await put();
    expect(speech.deleted).toEqual(['voice_fake1']);
    expect((await db.select().from(voiceProfiles))[0]?.providerVoiceId).toBe('voice_fake2');
    expect((await app.inject({ method: 'DELETE', url: '/api/v1/voice', headers: t })).statusCode).toBe(204);
    expect(speech.deleted).toEqual(['voice_fake1', 'voice_fake2']);
    expect(await db.select().from(voiceProfiles)).toHaveLength(0);
  });

  it('accepts the Arabic (ar-XA) consent statement', async () => {
    const { put } = await setup();
    expect((await put({ ...clips, consentLocale: 'ar-XA' })).statusCode).toBe(200);
    expect((await db.select().from(voiceProfiles))[0]?.consentLocale).toBe('ar-XA');
  });

  it('422 VOICE_REJECTED when the provider refuses the recordings, and nothing is saved', async () => {
    const { put } = await setup(fakeSpeech({ reject: true }));
    const res = await put();
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('VOICE_REJECTED');
    expect(await db.select().from(voiceProfiles)).toHaveLength(0);
  });
});

describe('narration voice per course and section', () => {
  it('uses the course choice, lets a section override it, and validates against the allowlist', async () => {
    const { app, speech, t, put } = await setup();
    await put();
    const course = (await app.inject({ method: 'POST', url: '/api/v1/courses', headers: t, payload: { title: 'Physics', language: 'en', audience: { targetAudience: 'Grade 10 students' } } })).json<{ id: string; narrationVoice: string }>();
    expect(course.narrationVoice).toBe('auto');
    const section = (await app.inject({ method: 'POST', url: `/api/v1/courses/${course.id}/sections`, headers: t, payload: { targetAudience: 'Grade 10', description: 'Inertia' } })).json<{ id: string; narrationVoice: string | null }>();
    expect(section.narrationVoice).toBeNull();
    const say = (text: string) => app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/speech`, headers: t, payload: { text } });

    await say('one');
    expect((await app.inject({ method: 'PATCH', url: `/api/v1/courses/${course.id}`, headers: t, payload: { narrationVoice: 'Puck' } })).json().narrationVoice).toBe('Puck');
    await say('two');
    expect((await app.inject({ method: 'PATCH', url: `/api/v1/sections/${section.id}`, headers: t, payload: { narrationVoice: 'mine' } })).json().narrationVoice).toBe('mine');
    await say('three');
    await app.inject({ method: 'PATCH', url: `/api/v1/sections/${section.id}`, headers: t, payload: { narrationVoice: null } });
    await say('four');
    expect(speech.calls).toEqual(['voice_fake1:one', 'Puck:two', 'voice_fake1:three', 'Puck:four']);

    expect((await app.inject({ method: 'PATCH', url: `/api/v1/courses/${course.id}`, headers: t, payload: { narrationVoice: 'Say something rude' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PATCH', url: `/api/v1/sections/${section.id}`, headers: t, payload: { narrationVoice: 'voice_someone_else' } })).statusCode).toBe(400);
  });

  it("'mine' without a cloned voice falls back to the server voice", async () => {
    const { app, speech, t } = await setup();
    const course = (await app.inject({ method: 'POST', url: '/api/v1/courses', headers: t, payload: { title: 'Physics', language: 'en', audience: { targetAudience: 'Grade 10 students' } } })).json<{ id: string }>();
    await app.inject({ method: 'PATCH', url: `/api/v1/courses/${course.id}`, headers: t, payload: { narrationVoice: 'mine' } });
    const section = (await app.inject({ method: 'POST', url: `/api/v1/courses/${course.id}/sections`, headers: t, payload: { targetAudience: 'Grade 10', description: 'Inertia' } })).json<{ id: string }>();
    await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/speech`, headers: t, payload: { text: 'hello' } });
    expect(speech.calls).toEqual(['hello']);
  });
});

describe('narration accent', () => {
  it('uses the accent for the course language, refuses one from another language, and resets on a language change', async () => {
    const { app, t } = await setup();
    const course = (await app.inject({ method: 'POST', url: '/api/v1/courses', headers: t, payload: { title: 'Physics', language: 'ar', audience: { targetAudience: 'Grade 10 students' } } })).json<{ id: string; narrationAccent: string }>();
    expect(course.narrationAccent).toBe('');
    const patch = (payload: object) => app.inject({ method: 'PATCH', url: `/api/v1/courses/${course.id}`, headers: t, payload });
    expect((await patch({ narrationAccent: 'ar-EG' })).json().narrationAccent).toBe('ar-EG');
    expect((await patch({ narrationAccent: 'en-GB' })).statusCode).toBe(400);
    expect((await patch({ narrationAccent: 'xx-YY' })).statusCode).toBe(400);
    expect((await patch({ language: 'en' })).json().narrationAccent).toBe('');
    expect((await patch({ narrationAccent: 'en-GB' })).json().narrationAccent).toBe('en-GB');
  });
});
