import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { auditLogs, courseImages, courseMembers, examQuestions, exams, learningResults, learningSessions, llmSettings, teachingParts, users } from '../src/db/schema.js';
import type { LlmRequest } from '../src/modules/ai/llm.js';
import { TUTOR_CHAT_SYSTEM_PROMPT } from '../src/modules/tutoring/tutoring.prompts.js';
import { tagReader, toTags } from '../src/modules/chat/student-records.js';
import { inlineJobs } from '../src/shared/jobs.js';
import { createUser, db, fakeEmbedder, fakeProvider, got, login, makeApp, resetDbBeforeEach, sseEvents, welcome } from './helpers.js';

resetDbBeforeEach();

const part = (type: string, title: string, extra: object = {}) => welcome({
  type, title, content: `${title} content`, narration: `${title} narration`, question: null, options: null, correctOptionId: null, expectedAnswer: null,
  rubric: null, interactionRequired: false, hint: null, correctFeedback: null, incorrectFeedback: null, objectives: [], citations: [], visuals: [], ...extra,
});
const plan = {
  title: 'Inertia lesson', summary: 'summary', objectives: ['Explain inertia'], durationMinutes: 10,
  parts: [
    part('introduction', 'Intro'),
    part('open_question', 'Check', { question: 'Why do passengers lurch?', expectedAnswer: 'SECRET-KEY bodies keep moving', rubric: 'SECRET-RUBRIC', interactionRequired: true }),
    part('summary', 'Recap'),
  ],
};
const turn = (t: object = {}) => JSON.stringify({ reply: 'Good thinking!', comprehension: 'partial', nextAction: 'ask', ...t });

type Session = { id: string; version: number; kind: string; status: string; part: { index: number; title: string } | null; messages: { role: string; text: string }[] };

async function setup() {
  let chatReply = 'ok';
  const provider = fakeProvider('gemini-flash', {
    reply: (req) => (req.system === TUTOR_CHAT_SYSTEM_PROMPT ? turn() : req.messages.some((m) => typeof m.content === 'string' && m.content.startsWith('<students>')) ? chatReply : JSON.stringify(plan)),
  });
  const queue = inlineJobs();
  const app = await makeApp({}, [provider, fakeProvider('gpt-sol', { ready: false })], queue, fakeEmbedder());
  await db.insert(llmSettings).values({ id: 1, activeModelKey: 'gemini-flash' });
  await createUser('admin', 'admin1');
  await createUser('teacher', 'teacher1');
  await createUser('teacher', 'teacher2');
  await createUser('student', 'student1', { displayName: 'Lina Haddad', email: 'lina@organization.test' });
  await createUser('student', 'student2', { email: 'omar@organization.test' });
  await createUser('teacher', 'teacher3', { email: 'teach3@organization.test' });
  await createUser('organization', 'organization1');
  const h = { sc: await login(app, 'organization1'), admin: await login(app, 'admin1'), t1: await login(app, 'teacher1'), t2: await login(app, 'teacher2'), s1: await login(app, 'student1'), s2: await login(app, 'student2') };
  /** A course with one generated, saved lesson. */
  const course = async (who: Record<string, string>, title = 'Physics') => {
    const c = (await app.inject({ method: 'POST', url: '/api/v1/courses', headers: who, payload: { title, language: 'en', audience: { targetAudience: 'Grade 10' } } })).json<{ id: string }>();
    const s = (await app.inject({ method: 'POST', url: `/api/v1/courses/${c.id}/lessons`, headers: who, payload: { targetAudience: '', description: 'Teach inertia with a bus.' } })).json<{ id: string }>();
    await app.inject({ method: 'POST', url: `/api/v1/lessons/${s.id}/generate`, headers: who });
    await queue.idle();
    await app.inject({ method: 'POST', url: `/api/v1/lessons/${s.id}/draft/accept`, headers: who });
    return { id: c.id, lessonId: s.id };
  };
  const patch = async (who: Record<string, string>, id: string, payload: object) => app.inject({ method: 'PATCH', url: `/api/v1/courses/${id}`, headers: who, payload });
  const publish = async (who: Record<string, string>, id: string, published = true) => app.inject({ method: 'POST', url: `/api/v1/courses/${id}/publish`, headers: who, payload: { published } });
  const chat = async (who: Record<string, string>, content: string) => {
    const conv = (await app.inject({ method: 'POST', url: '/api/v1/conversations', headers: who })).json<{ id: string }>();
    const res = await app.inject({ method: 'POST', url: `/api/v1/conversations/${conv.id}/messages`, headers: who, payload: { content } });
    return sseEvents(res.body);
  };
  return { app, provider, queue, h, course, patch, publish, chat, setChatReply: (r: string) => (chatReply = r) };
}

describe('admin library and duplication', () => {
  it('lets only an organization see and copy a published admin course into its own private, editable course', async () => {
    const { app, h, course, patch, publish } = await setup();
    const src = await course(h.admin, 'Admin physics');
    // Unpublished admin courses are neither listed nor copyable, public or not.
    expect((await app.inject({ method: 'POST', url: `/api/v1/courses/${src.id}/duplicate`, headers: h.sc })).statusCode).toBe(404);
    expect((await patch(h.admin, src.id, { visibility: 'public' })).statusCode).toBe(200);
    expect((await app.inject({ url: '/api/v1/catalog?templates=1', headers: h.sc })).json<{ items: unknown[] }>().items).toHaveLength(0);
    expect((await patch(h.admin, src.id, { visibility: 'private' })).statusCode).toBe(200);
    // Published is enough for the organization library, even while private; joining still needs public.
    expect((await publish(h.admin, src.id)).statusCode).toBe(200);
    expect((await app.inject({ url: '/api/v1/catalog?templates=1', headers: h.sc })).json<{ items: { id: string }[] }>().items.map((c) => c.id)).toEqual([src.id]);
    expect((await app.inject({ method: 'POST', url: `/api/v1/courses/${src.id}/join`, headers: h.sc })).statusCode).toBe(404);
    expect((await app.inject({ url: `/api/v1/courses/${src.id}/overview`, headers: h.sc })).json<{ canJoin: boolean }>().canJoin).toBe(false);
    // The organization reads the library course and previews it, read-only; it can't edit it or learn it as a student.
    const view = (await app.inject({ url: `/api/v1/courses/${src.id}`, headers: h.sc })).json<{ course: { access: string } }>();
    expect(view.course.access).toBe('viewer');
    expect((await app.inject({ url: `/api/v1/lessons/${src.lessonId}`, headers: h.sc })).json<{ canEdit: boolean; parts: unknown[] }>()).toMatchObject({ canEdit: false, parts: expect.any(Array) as unknown });
    expect((await patch(h.sc, src.id, { title: 'Mine now' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/v1/courses/${src.id}/learn`, headers: h.sc })).statusCode).toBe(404);
    const preview = await app.inject({ method: 'POST', url: '/api/v1/learning-sessions', headers: h.sc, payload: { lessonId: src.lessonId, source: 'saved' } });
    expect(preview.statusCode).toBeLessThan(300);
    for (const who of [h.t1, h.s1]) {
      // Teachers: not visible (404); students: not their route at all (403).
      expect([403, 404]).toContain((await app.inject({ url: `/api/v1/courses/${src.id}`, headers: who })).statusCode);
      expect([403, 404]).toContain((await app.inject({ url: `/api/v1/lessons/${src.lessonId}`, headers: who })).statusCode);
    }
    for (const who of [h.t1, h.s1]) expect((await app.inject({ url: `/api/v1/courses/${src.id}/overview`, headers: who })).statusCode).toBe(404);
    expect((await patch(h.admin, src.id, { visibility: 'public' })).statusCode).toBe(200);
    const lib = (await app.inject({ url: '/api/v1/catalog?templates=1', headers: h.sc })).json<{ items: { id: string; owner: { role: string } }[] }>();
    expect(lib.items.map((c) => c.id)).toEqual([src.id]);
    expect((await app.inject({ url: `/api/v1/courses/${src.id}/overview`, headers: h.sc })).json<{ canDuplicate: boolean }>().canDuplicate).toBe(true);
    // Teachers and students never see the library: not listed, not openable, not copyable.
    for (const who of [h.t1, h.s1]) {
      expect((await app.inject({ url: '/api/v1/catalog?templates=1', headers: who })).json<{ items: unknown[] }>().items).toHaveLength(0);
      expect((await app.inject({ url: '/api/v1/catalog', headers: who })).json<{ items: unknown[] }>().items).toHaveLength(0);
      expect((await app.inject({ url: `/api/v1/courses/${src.id}/overview`, headers: who })).statusCode).toBe(404);
      expect((await app.inject({ method: 'POST', url: `/api/v1/courses/${src.id}/join`, headers: who })).statusCode).toBe(404);
      expect((await app.inject({ method: 'POST', url: `/api/v1/courses/${src.id}/duplicate`, headers: who })).statusCode).toBe(403);
    }

    // The course's published exam (linked to its lesson) comes along; its draft does not.
    const adminId = (await app.inject({ url: '/api/v1/auth/me', headers: h.admin })).json<{ id: string }>().id;
    const [exam] = await db.insert(exams).values({ ownerId: adminId, courseId: src.id, lessonId: src.lessonId, title: 'Physics check', totalMarks: 4, status: 'published' }).returning({ id: exams.id });
    await db.insert(examQuestions).values({ examId: got(exam).id, position: 0, type: 'free_text', prompt: 'What is force?', marks: 4, expectedAnswer: 'A push or pull', lessonId: src.lessonId });
    await db.insert(exams).values({ ownerId: adminId, courseId: src.id, title: 'Unfinished', totalMarks: 4 });
    const copy = await app.inject({ method: 'POST', url: `/api/v1/courses/${src.id}/duplicate`, headers: h.sc });
    expect(copy.statusCode).toBe(201);
    const id = copy.json<{ id: string }>().id;
    const copied = (await app.inject({ url: '/api/v1/exams', headers: h.sc })).json<{ items: { id: string; title: string; status: string; lessonId: string | null; questions: number }[] }>().items;
    expect(copied).toEqual([expect.objectContaining({ title: 'Physics check', status: 'draft', questions: 1 })]);
    const full = (await app.inject({ url: `/api/v1/exams/${got(copied[0]).id}`, headers: h.sc })).json<{ course: { id: string }; lesson: { id: string } | null; questions: { lessonId: string | null; expectedAnswer: string }[] }>();
    expect(full.course.id).toBe(id);
    expect(full.lesson?.id).not.toBe(src.lessonId); // the copied lesson
    expect(full.questions[0]).toMatchObject({ lessonId: full.lesson?.id, expectedAnswer: 'A push or pull' });
    const mine = (await app.inject({ url: `/api/v1/courses/${id}`, headers: h.sc })).json<{ course: { visibility: string; sourceCourseId: string; title: string }; lessons: { id: string; partCount: number }[] }>();
    expect(mine.course).toMatchObject({ visibility: 'private', sourceCourseId: src.id, title: 'Admin physics' });
    expect(mine.lessons[0]?.partCount).toBe(3);
    // The copy is the organization's own: it changes its voice; the admin's course is untouched.
    expect((await patch(h.sc, id, { narrationVoice: 'Kore' })).json<{ narrationVoice: string }>().narrationVoice).toBe('Kore');
    expect((await app.inject({ url: `/api/v1/courses/${src.id}`, headers: h.admin })).json<{ course: { narrationVoice: string } }>().course.narrationVoice).not.toBe('Kore');
    expect((await app.inject({ url: `/api/v1/courses/${id}`, headers: h.t2 })).statusCode).toBe(404);
  });

  it('lists published public courses to signed-out visitors, without owner ids or library courses', async () => {
    const { app, h, course, publish } = await setup();
    const shown = await course(h.t1, 'Shown');
    await publish(h.t1, shown.id);
    await course(h.t2, 'Unpublished');
    const priv = await course(h.t2, 'Private');
    await app.inject({ method: 'PATCH', url: `/api/v1/courses/${priv.id}`, headers: h.t2, payload: { visibility: 'private' } });
    await publish(h.t2, priv.id);
    const lib = await course(h.admin, 'Library');
    await publish(h.admin, lib.id);
    const res = await app.inject({ url: '/api/v1/public/catalog' });
    expect(res.statusCode).toBe(200);
    const items = res.json<{ items: Record<string, unknown>[] }>().items;
    expect(items.map((c) => c.title)).toEqual(['Shown']);
    expect(Object.keys(items[0] ?? {}).sort()).toEqual(['bannerAt', 'bannerUrl', 'description', 'grade', 'id', 'language', 'lessonCount', 'logoAt', 'logoUrl', 'teacher', 'title']);
    // Signed in, the cards also list lesson titles: the catalog and the teacher's own course list.
    const signedIn = (await app.inject({ url: '/api/v1/catalog', headers: h.t2 })).json<{ items: { id: string; lessons: string[] }[] }>().items;
    expect(signedIn.find((c) => c.id === shown.id)?.lessons).toEqual(['Inertia lesson']);
    const own = (await app.inject({ url: '/api/v1/courses', headers: h.t1 })).json<{ items: { id: string; lessons: string[] }[] }>().items;
    expect(own.find((c) => c.id === shown.id)?.lessons).toEqual(['Inertia lesson']);
    // Images: a listed course's only (none uploaded here: 404), and never an unlisted one's.
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4c40000000049454e44ae426082', 'hex');
    for (const c of [shown, priv]) await app.inject({ method: 'PUT', url: `/api/v1/courses/${c.id}/images/logo`, headers: { ...(c === shown ? h.t1 : h.t2), 'content-type': 'application/octet-stream' }, payload: png });
    const img = await app.inject({ url: `/api/v1/public/courses/${shown.id}/images/logo` });
    expect(img.statusCode).toBe(200);
    expect(img.headers['content-type']).toBe('image/png');
    expect(img.rawPayload.equals(png)).toBe(true);
    // Stored in the bucket: the row keeps only the object key.
    const [row] = await db.select().from(courseImages).where(eq(courseImages.courseId, shown.id));
    expect(row?.content).toBeNull();
    expect(row?.storageKey).toMatch(new RegExp(`^${shown.id}/logo/[0-9a-f]{64}\\.png$`));
    expect((await app.inject({ url: `/api/v1/public/courses/${priv.id}/images/logo` })).statusCode).toBe(404);
    expect((await app.inject({ url: `/api/v1/public/courses/${lib.id}/images/banner` })).statusCode).toBe(404);
  });

  it("does not offer a teacher's public course as a template", async () => {
    const { app, h, course, patch, publish } = await setup();
    const c = await course(h.t2);
    await patch(h.t2, c.id, { visibility: 'public' });
    await publish(h.t2, c.id);
    expect((await app.inject({ method: 'POST', url: `/api/v1/courses/${c.id}/duplicate`, headers: h.sc })).statusCode).toBe(404);
    expect((await app.inject({ url: '/api/v1/catalog', headers: h.s1 })).json<{ items: unknown[] }>().items).toHaveLength(1);
    expect((await app.inject({ url: '/api/v1/catalog?templates=1', headers: h.sc })).json<{ items: unknown[] }>().items).toHaveLength(0);
  });
});

describe('joining and invitations', () => {
  it('keeps private courses invite-only and public courses open to join', async () => {
    const { app, h, course, patch, publish } = await setup();
    const c = await course(h.t1);
    const join = async (who: Record<string, string>) => app.inject({ method: 'POST', url: `/api/v1/courses/${c.id}/join`, headers: who });
    expect((await app.inject({ url: `/api/v1/courses/${c.id}/overview`, headers: h.s1 })).statusCode).toBe(404);
    expect((await join(h.s1)).statusCode).toBe(404);

    // A list of emails at once: accounts are invited (any case), unknown emails reported; only the owner may invite.
    const invite = async (who: Record<string, string>, emails: string[]) => app.inject({ method: 'POST', url: `/api/v1/courses/${c.id}/invites`, headers: who, payload: { emails } });
    expect((await invite(h.t2, ['lina@organization.test'])).statusCode).toBe(404);
    expect((await invite(h.t1, ['not-an-email'])).statusCode).toBe(400);
    expect((await invite(h.t1, Array.from({ length: 51 }, (_, i) => `x${i}@organization.test`))).statusCode).toBe(400);
    const inv = await invite(h.t1, ['LINA@organization.test', 'nobody@organization.test', 'lina@organization.test', 'teach3@organization.test']);
    expect(inv.statusCode).toBe(200);
    expect(inv.json<{ results: object }>().results).toEqual({ invited: ['lina@organization.test', 'teach3@organization.test'], alreadyMember: [], notFound: ['nobody@organization.test'] });
    expect(inv.json<{ invites: { displayName: string }[] }>().invites).toHaveLength(2);
    expect((await app.inject({ url: '/api/v1/me/invites', headers: h.s1 })).json<{ items: { course: { id: string } }[] }>().items[0]?.course.id).toBe(c.id);
    expect((await app.inject({ url: '/api/v1/me/invites', headers: h.s2 })).json<{ items: unknown[] }>().items).toHaveLength(0);

    const joined = await join(h.s1);
    expect(joined.json<{ joined: boolean; progress: { status: string } }>()).toMatchObject({ joined: true, progress: { status: 'not_started' } });
    expect((await app.inject({ url: '/api/v1/me/invites', headers: h.s1 })).json<{ items: unknown[] }>().items).toHaveLength(0);
    expect((await join(h.s2)).statusCode).toBe(404);
    expect((await invite(h.t1, ['lina@organization.test'])).json<{ results: { alreadyMember: string[] } }>().results.alreadyMember).toEqual(['lina@organization.test']);

    await patch(h.t1, c.id, { visibility: 'public' });
    expect((await join(h.s2)).statusCode).toBe(404); // public but unpublished: invite-only until published
    await publish(h.t1, c.id);
    expect((await join(h.s2)).statusCode).toBe(200);
    expect((await join(h.t1)).statusCode).toBe(409);
    const members = (await app.inject({ url: `/api/v1/courses/${c.id}/members`, headers: h.t1 })).json<{ members: { displayName: string }[] }>();
    expect(members.members).toHaveLength(2);
    expect((await app.inject({ url: `/api/v1/courses/${c.id}/members`, headers: h.t2 })).statusCode).toBe(404);
  });
});

describe('learning a joined course', () => {
  it('resumes at the same part, records results for learners only, and keeps answer keys out', async () => {
    const { app, h, course, patch, publish } = await setup();
    const c = await course(h.t1);
    await patch(h.t1, c.id, { visibility: 'public' });
    await publish(h.t1, c.id);
    const learn = async (who: Record<string, string>) => app.inject({ method: 'POST', url: `/api/v1/courses/${c.id}/learn`, headers: who });
    expect((await learn(h.s1)).statusCode).toBe(404); // not joined yet
    expect((await learn(h.t1)).statusCode).toBe(404); // owners preview instead
    await app.inject({ method: 'POST', url: `/api/v1/courses/${c.id}/join`, headers: h.s1 });

    // Concurrent first calls (a double click or double render) resume one journey, never fork the learner's progress.
    const both = await Promise.all([learn(h.s1), learn(h.s1)]);
    const [v, twin] = [both[0].json<Session>(), both[1].json<Session>()];
    expect(twin.id).toBe(v.id);
    expect(v).toMatchObject({ kind: 'student', status: 'active', part: { index: 0, title: 'Intro' } });
    const turn1 = (await app.inject({ method: 'POST', url: `/api/v1/learning-sessions/${v.id}/turns`, headers: h.s1, payload: { turnId: 'turn-0001', version: v.version, action: 'understood' } })).json<Session>();
    expect(turn1.part?.index).toBe(1);
    const turn2 = await app.inject({ method: 'POST', url: `/api/v1/learning-sessions/${v.id}/turns`, headers: h.s1, payload: { turnId: 'turn-0002', version: turn1.version, action: 'message', text: 'Because they keep moving' } });
    expect(turn2.statusCode).toBe(200);
    expect(turn2.body).not.toContain('SECRET-KEY');
    expect(turn2.body).not.toContain('SECRET-RUBRIC');

    // Closing and reopening comes back to the same session and part.
    const again = (await learn(h.s1)).json<Session>();
    expect(again.id).toBe(v.id);
    expect(again.part?.index).toBe(1);
    // Progress can't be wiped by the learner, and nobody else can read the session.
    expect((await app.inject({ method: 'DELETE', url: `/api/v1/learning-sessions/${v.id}`, headers: h.s1 })).statusCode).toBe(403);
    expect((await app.inject({ url: `/api/v1/learning-sessions/${v.id}`, headers: h.t1 })).statusCode).toBe(404);
    expect((await app.inject({ url: `/api/v1/learning-sessions/${v.id}`, headers: h.s2 })).statusCode).toBe(404);
    // A member hears the narration; a non-member does not.
    expect((await app.inject({ method: 'POST', url: `/api/v1/lessons/${c.lessonId}/speech`, headers: h.s1, payload: { text: 'Hello' } })).statusCode).not.toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/v1/lessons/${c.lessonId}/speech`, headers: h.s2, payload: { text: 'Hello' } })).statusCode).toBe(404);

    const results = await db.select().from(learningResults).where(eq(learningResults.sessionId, v.id));
    expect(results.map((r) => [r.partIndex, r.comprehension, r.answer])).toEqual(
      expect.arrayContaining([
        [0, 'self_reported', null],
        [1, 'partial', 'Because they keep moving'],
      ]),
    );
    const members = (await app.inject({ url: `/api/v1/courses/${c.id}/members`, headers: h.t1 })).json<{ members: { progress: { status: string; percent: number } }[] }>();
    expect(members.members[0]?.progress).toMatchObject({ status: 'active' });
    expect(members.members[0]?.progress.percent).toBeGreaterThan(0);

    // A teacher preview never leaves results.
    const preview = (await app.inject({ method: 'POST', url: '/api/v1/learning-sessions', headers: h.t1, payload: { lessonId: c.lessonId, source: 'saved' } })).json<Session>();
    await app.inject({ method: 'POST', url: `/api/v1/learning-sessions/${preview.id}/turns`, headers: h.t1, payload: { turnId: 'turn-prev1', version: preview.version, action: 'understood' } });
    expect(await db.select().from(learningResults).where(eq(learningResults.sessionId, preview.id))).toHaveLength(0);
    // Members cannot start previews (drafts or saved).
    expect((await app.inject({ method: 'POST', url: '/api/v1/learning-sessions', headers: h.s1, payload: { lessonId: c.lessonId, source: 'saved' } })).statusCode).toBe(403);
  });
});

describe("teacher assistant and learners' performance", () => {
  it('gives the owner learner records under tags only, and shows names again in the reply', async () => {
    const { app, provider, h, course, patch, publish, chat, setChatReply } = await setup();
    const c = await course(h.t1);
    await patch(h.t1, c.id, { visibility: 'public' });
    await publish(h.t1, c.id);
    await app.inject({ method: 'POST', url: `/api/v1/courses/${c.id}/join`, headers: h.s1 });
    const v = (await app.inject({ method: 'POST', url: `/api/v1/courses/${c.id}/learn`, headers: h.s1 })).json<Session>();
    await app.inject({ method: 'POST', url: `/api/v1/learning-sessions/${v.id}/turns`, headers: h.s1, payload: { turnId: 'turn-0001', version: v.version, action: 'skip' } });

    setChatReply('[S1] skipped the intro.');
    const events = await chat(h.t1, 'How is Lina Haddad doing?');
    const req = (provider.calls as LlmRequest[]).at(-1);
    const sent = JSON.stringify(req?.messages);
    expect(sent).toContain('[S1]');
    expect(sent).toContain('skipped 1');
    expect(sent).not.toContain('Lina');
    expect(events.filter((e) => e.event === 'delta').map((e) => (e.data as { text: string }).text).join('')).toBe('Lina Haddad skipped the intro.');
    // The first message gets an AI title: the learner goes to the model as a tag and comes back as a name.
    expect(events.find((e) => e.event === 'title')?.data).toEqual({ title: 'Chat about Lina Haddad and maths' });
    expect(JSON.stringify(provider.titleCalls.at(-1)?.messages)).toContain('<first_message>How is [S1] doing?');
    expect(JSON.stringify(provider.titleCalls)).not.toContain('Lina');
    const list = (await app.inject({ method: 'GET', url: '/api/v1/conversations', headers: h.t1 })).json<{ items: { title: string }[] }>();
    expect(list.items[0]?.title).toBe('Chat about Lina Haddad and maths');

    // A progress chart for a learner: the model's numbers are replaced by the real ones, and the tag by the name.
    setChatReply('Here:\n```progress\n{"learner": "[S1]", "course": "Physics", "percent": 100, "done": 0, "total": 0}\n```');
    const chart = (await chat(h.t1, 'Show Lina Haddad progress as a pie chart')).filter((e) => e.event === 'delta').map((e) => (e.data as { text: string }).text).join('');
    const block = JSON.parse(/```progress\n(.*)\n```/.exec(chart)?.[1] ?? '{}') as { learner: string; percent: number; done: number; total: number };
    expect(block).toMatchObject({ learner: 'Lina Haddad', done: 1 });
    expect(block.percent).toBeGreaterThan(0);
    expect(block.percent).toBeLessThan(100);
    expect(JSON.stringify((provider.calls as LlmRequest[]).at(-1)?.system)).toContain('```progress');

    // Another teacher's assistant knows nothing about these learners.
    await chat(h.t2, 'How are my students?');
    expect(JSON.stringify((provider.calls as LlmRequest[]).at(-1)?.messages)).toContain('(no learners yet)');
  });

  it('maps names to tags and back, also across streamed chunks', () => {
    const roster = { tags: new Map([['u1', 'S1'], ['u2', 'S2']]), names: new Map([['S1', 'Lina Haddad'], ['S2', 'Omar Ali']]) };
    expect(toTags('lina haddad and Omar? Linas no.', roster)).toBe('[S1] and [S2]? Linas no.');
    const r = tagReader(roster);
    expect(['Ask [', 'S', '2] or [S1', '] now [S9]'].map((x) => r.push(x)).join('') + r.flush()).toBe('Ask Omar Ali or Lina Haddad now [S9]');
  });
});

describe('course save and publish', () => {
  it('saves every pending lesson draft at once and publishes only a course with parts', async () => {
    const { app, h, publish, queue } = await setup();
    const c = (await app.inject({ method: 'POST', url: '/api/v1/courses', headers: h.t1, payload: { title: 'Empty', language: 'en', audience: { targetAudience: 'Grade 10' } } })).json<{ id: string }>();
    expect((await publish(h.t1, c.id)).json<{ error: { code: string } }>().error.code).toBe('COURSE_EMPTY');
    const sec = async () => (await app.inject({ method: 'POST', url: `/api/v1/courses/${c.id}/lessons`, headers: h.t1, payload: { targetAudience: '', description: 'Teach inertia with a bus.' } })).json<{ id: string }>();
    const [a, b] = [await sec(), await sec()];
    for (const s of [a, b]) await app.inject({ method: 'POST', url: `/api/v1/lessons/${s.id}/generate`, headers: h.t1 });
    await queue.idle();
    type Detail = { course: { status: string }; lessons: { status: string; partCount: number }[] };
    // Other teachers can neither save nor publish it.
    expect((await app.inject({ method: 'POST', url: `/api/v1/courses/${c.id}/save`, headers: h.t2 })).statusCode).toBe(404);
    expect((await publish(h.t2, c.id)).statusCode).toBe(404);
    expect((await publish(h.s1, c.id)).statusCode).toBe(403);
    const saved = (await app.inject({ method: 'POST', url: `/api/v1/courses/${c.id}/save`, headers: h.t1 })).json<Detail>();
    expect(saved.lessons.map((s) => s.status)).toEqual(['ready', 'ready']);
    expect(saved.lessons.every((s) => s.partCount > 0)).toBe(true);
    expect(saved.course.status).toBe('draft');
    expect((await publish(h.t1, c.id)).json<Detail>().course.status).toBe('published');
    expect((await publish(h.t1, c.id, false)).json<Detail>().course.status).toBe('draft');
    const [row] = await db.select().from(auditLogs).where(eq(auditLogs.action, 'course.published'));
    expect(row?.targetId).toBe(c.id);
  });
});

describe('profiles', () => {
  it('shows only the courses the owner chose, to signed-in users', async () => {
    const { app, h, course, patch } = await setup();
    const shown = await course(h.t1, 'Shown course');
    await course(h.t1, 'Hidden course');
    await patch(h.t1, shown.id, { profileVisible: true });
    const t1 = (await app.inject({ url: '/api/v1/auth/me', headers: h.t1 })).json<{ id: string }>().id;
    expect((await app.inject({ url: `/api/v1/profiles/${t1}` })).statusCode).toBe(401);
    const seen = (await app.inject({ url: `/api/v1/profiles/${t1}`, headers: h.s1 })).json<{ own: boolean; teaches: { title: string }[] }>();
    expect(seen.own).toBe(false);
    expect(seen.teaches.map((c) => c.title)).toEqual(['Shown course']);
    const own = (await app.inject({ method: 'PATCH', url: '/api/v1/me/profile', headers: h.t1, payload: { headline: 'Physics teacher', bio: 'I love inertia.' } })).json<{ own: boolean; headline: string; teaches: unknown[] }>();
    expect(own).toMatchObject({ own: true, headline: 'Physics teacher' });
    expect(own.teaches).toHaveLength(2);
    expect((await app.inject({ url: `/api/v1/profiles/${crypto.randomUUID()}`, headers: h.s1 })).statusCode).toBe(404);
  });
});

describe('completion certificate', () => {
  it('issues the certificate only to the learner who finished the course', async () => {
    const { app, h, course } = await setup();
    const c = await course(h.t1, 'Physics basics');
    const idOf = async (u: string) => got((await db.select({ id: users.id }).from(users).where(eq(users.username, u)))[0]).id;
    const [s1, s2] = [await idOf('student1'), await idOf('student2')];
    await db.insert(courseMembers).values([{ courseId: c.id, userId: s1 }, { courseId: c.id, userId: s2 }]);
    const [s] = await db.insert(learningSessions).values({ userId: s1, courseId: c.id, kind: 'student', lessonId: c.lessonId }).returning({ id: learningSessions.id });
    const cert = (who: Record<string, string>) => app.inject({ url: `/api/v1/me/certificates/${c.id}`, headers: who });
    expect((await cert(h.s1)).statusCode).toBe(404); // still learning
    await db.update(learningSessions).set({ status: 'finished' }).where(eq(learningSessions.id, got(s).id));
    const ok = await cert(h.s1);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ learner: 'Lina Haddad', course: 'Physics basics', lessons: 1, number: got(s).id.slice(0, 8).toUpperCase() });
    expect(ok.json()).toMatchObject({ template: 'classic' });
    // The teacher picks a design, or turns the certificate off (then nobody gets one).
    expect((await app.inject({ method: 'PATCH', url: `/api/v1/courses/${c.id}`, headers: h.t1, payload: { certificate: 'playful' } })).json()).toMatchObject({ certificate: 'playful' });
    expect((await cert(h.s1)).json()).toMatchObject({ template: 'playful' });
    expect((await app.inject({ method: 'PATCH', url: `/api/v1/courses/${c.id}`, headers: h.t1, payload: { certificate: 'gold' } })).statusCode).toBe(400);
    await app.inject({ method: 'PATCH', url: `/api/v1/courses/${c.id}`, headers: h.t1, payload: { certificate: 'none' } });
    expect((await cert(h.s1)).statusCode).toBe(404);
    await app.inject({ method: 'PATCH', url: `/api/v1/courses/${c.id}`, headers: h.t1, payload: { certificate: 'classic' } });
    expect((await cert(h.s2)).statusCode).toBe(404); // a classmate who did not finish
    expect((await cert(h.t1)).statusCode).toBe(404); // not a learner of it
    await db.delete(courseMembers).where(eq(courseMembers.userId, s1));
    expect((await cert(h.s1)).statusCode).toBe(404); // left the course
  });

  it('lists each course with its parts, learners and their average progress', async () => {
    const { app, h, course } = await setup();
    const c = await course(h.t1, 'Physics basics');
    const idOf = async (u: string) => got((await db.select({ id: users.id }).from(users).where(eq(users.username, u)))[0]).id;
    const [s1, s2] = [await idOf('student1'), await idOf('student2')];
    await db.insert(teachingParts).values([0, 1].map((position) => ({ lessonId: c.lessonId, position, type: 'concept', title: `P${position}` })));
    await db.insert(courseMembers).values([{ courseId: c.id, userId: s1 }, { courseId: c.id, userId: s2 }]);
    await db.insert(learningSessions).values({ userId: s1, courseId: c.id, kind: 'student', lessonId: c.lessonId, status: 'finished' });
    const list = (await app.inject({ url: '/api/v1/courses?limit=50', headers: h.t1 })).json<{ items: { id: string }[] }>();
    // The helper's 3 parts plus these 2; one learner finished, one has not started: 50%.
    expect(list.items.find((x) => x.id === c.id)).toMatchObject({ partCount: 5, learnerCount: 2, avgProgress: 50 });
  });

  it('shows certificate numbers to the course teacher only', async () => {
    const { app, h, course } = await setup();
    const c = await course(h.t1, 'Physics basics');
    const idOf = async (u: string) => got((await db.select({ id: users.id }).from(users).where(eq(users.username, u)))[0]).id;
    const [s1, s2] = [await idOf('student1'), await idOf('student2')];
    await db.insert(courseMembers).values([{ courseId: c.id, userId: s1 }, { courseId: c.id, userId: s2 }]);
    await db.insert(learningSessions).values({ userId: s1, courseId: c.id, kind: 'student', lessonId: c.lessonId, status: 'finished' });
    const stats = (who?: Record<string, string>) => app.inject({ url: `/api/v1/courses/${c.id}/certificate-stats`, headers: who });
    const ok = await stats(h.t1);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ issued: 1, learning: 1 });
    expect((await stats()).statusCode).toBe(401);
    expect((await stats(h.s1)).statusCode).toBe(403);
    expect((await stats(h.t2)).statusCode).toBe(404); // another teacher's course
  });
});
