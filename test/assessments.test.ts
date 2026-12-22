import { describe, expect, it } from 'vitest';
import { assessments, llmSettings } from '../src/db/schema.js';
import type { LlmRequest } from '../src/modules/ai/llm.js';
import { inlineJobs } from '../src/shared/jobs.js';
import { createUser, db, fakeProvider, login, makeApp, resetDbBeforeEach } from './helpers.js';

resetDbBeforeEach();

const part = (type: string) => ({ type, title: type, content: 'Inertia keeps objects moving.', narration: 'n', question: null, options: null, correctOptionId: null, expectedAnswer: null, rubric: null, interactionRequired: false, hint: null, correctFeedback: null, incorrectFeedback: null, objectives: [], citations: [] });
const SECTION_PLAN = { title: 'Inertia', summary: 's', objectives: ['o'], durationMinutes: 20, suggestedAssessments: ['Quiz on inertia'], parts: [part('introduction'), part('concept'), part('summary')] };
const ASSESSMENT_PLAN = {
  title: 'Inertia quiz',
  questions: [
    { type: 'multiple_choice', prompt: 'What keeps a puck sliding?', options: [{ id: 'a', text: 'Inertia' }, { id: 'b', text: 'Friction' }], correctOptionId: 'a', expectedAnswer: null, rubric: null, points: 2 },
    { type: 'essay', prompt: 'Explain inertia.', options: null, correctOptionId: null, expectedAnswer: 'Resistance to change in motion.', rubric: '2 pts definition', points: 4 },
  ],
};

async function setup() {
  let reply = JSON.stringify(SECTION_PLAN);
  const provider = fakeProvider('gemini-flash', { reply: () => reply });
  const queue = inlineJobs();
  const app = await makeApp({}, [provider, fakeProvider('gpt-sol', { ready: false })], queue);
  await db.insert(llmSettings).values({ id: 1, activeModelKey: 'gemini-flash' });
  await createUser('teacher', 'teacher1');
  await createUser('teacher', 'teacher2');
  await createUser('student', 'student1');
  const t = await login(app, 'teacher1');
  const course = (await app.inject({ method: 'POST', url: '/api/v1/courses', headers: t, payload: { title: 'Physics', language: 'en', audience: { targetAudience: 'Grade 10 students' } } })).json<{ id: string }>();
  const section = (await app.inject({ method: 'POST', url: `/api/v1/courses/${course.id}/sections`, headers: t, payload: { targetAudience: 'Grade 9', description: 'Teach inertia with examples.' } })).json<{ id: string }>();
  await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/generate`, headers: t });
  await queue.idle();
  await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/draft/accept`, headers: t });
  return { app, provider, queue, t, course, section, setReply: (r: string) => (reply = r) };
}

type A = { id: string; status: string; source: string; questionCount: number; title: string; lastError: string | null };

describe('assessments', () => {
  it('generating a section never creates assessments by itself', async () => {
    const { app, t, section } = await setup();
    expect(await db.select().from(assessments)).toHaveLength(0);
    expect((await app.inject({ url: `/api/v1/sections/${section.id}/assessments`, headers: t })).json<{ items: A[] }>().items).toEqual([]);
  });

  it('creates an AI assessment only after the draft is saved when the teacher ticked it at section creation', async () => {
    const { app, queue, t, course, setReply } = await setup();
    const sec = (await app.inject({ method: 'POST', url: `/api/v1/courses/${course.id}/sections`, headers: t, payload: { targetAudience: 'Grade 9', description: 'Teach inertia with examples.', autoAssessment: true } })).json<{ id: string; autoAssessment: boolean }>();
    expect(sec.autoAssessment).toBe(true);
    await app.inject({ method: 'POST', url: `/api/v1/sections/${sec.id}/generate`, headers: t });
    await queue.idle();
    expect(await db.select().from(assessments)).toHaveLength(0); // nothing while the draft is under review

    setReply(JSON.stringify(ASSESSMENT_PLAN));
    const saved = (await app.inject({ method: 'POST', url: `/api/v1/sections/${sec.id}/draft/accept`, headers: t })).json<{ section: { autoAssessment: boolean } }>();
    expect(saved.section.autoAssessment).toBe(false);
    await queue.idle();
    const items = (await app.inject({ url: `/api/v1/sections/${sec.id}/assessments`, headers: t })).json<{ items: A[] }>().items;
    expect(items).toEqual([expect.objectContaining({ source: 'ai', status: 'draft', questionCount: 2 })]);

    // Regenerating and saving again does not create a second one.
    setReply(JSON.stringify(SECTION_PLAN));
    await app.inject({ method: 'POST', url: `/api/v1/sections/${sec.id}/generate`, headers: t });
    await queue.idle();
    await app.inject({ method: 'POST', url: `/api/v1/sections/${sec.id}/draft/accept`, headers: t });
    await queue.idle();
    expect(await db.select().from(assessments)).toHaveLength(1);
  });

  it('enforces teacher-only access and ownership (404 for other teachers)', async () => {
    const { app, t, section } = await setup();
    const a = (await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/assessments`, headers: t, payload: { title: 'Mine' } })).json<A>();
    const t2 = await login(app, 'teacher2');
    const s = await login(app, 'student1');
    expect((await app.inject({ url: `/api/v1/assessments/${a.id}` })).statusCode).toBe(401);
    expect((await app.inject({ url: `/api/v1/assessments/${a.id}`, headers: s })).statusCode).toBe(403);
    for (const req of [
      { method: 'GET' as const, url: `/api/v1/assessments/${a.id}` },
      { method: 'PATCH' as const, url: `/api/v1/assessments/${a.id}`, payload: { title: 'x y' } },
      { method: 'DELETE' as const, url: `/api/v1/assessments/${a.id}` },
      { method: 'POST' as const, url: `/api/v1/assessments/${a.id}/questions`, payload: { type: 'essay' } },
      { method: 'POST' as const, url: `/api/v1/sections/${section.id}/assessments`, payload: { title: 'Steal' } },
      { method: 'POST' as const, url: `/api/v1/sections/${section.id}/assessments/generate`, payload: {} },
    ]) {
      const res = await app.inject({ ...req, headers: t2 });
      expect(res.statusCode, req.url).toBe(404);
      expect(res.body).not.toContain('Mine');
    }
  });

  it('manual: create, add and edit questions, and publish only when complete', async () => {
    const { app, t, section } = await setup();
    const a = (await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/assessments`, headers: t, payload: { title: 'Unit check' } })).json<A>();
    expect(a).toMatchObject({ source: 'manual', status: 'draft' });
    const q = (await app.inject({ method: 'POST', url: `/api/v1/assessments/${a.id}/questions`, headers: t, payload: { type: 'multiple_choice', prompt: 'Pick one' } })).json<{ id: string; options: { id: string }[] }>();
    expect(q.options).toHaveLength(2);
    const publish = () => app.inject({ method: 'PATCH', url: `/api/v1/assessments/${a.id}`, headers: t, payload: { status: 'published' } });
    expect((await publish()).json<{ error: { code: string } }>().error.code).toBe('ASSESSMENT_INCOMPLETE');
    await app.inject({ method: 'PATCH', url: `/api/v1/assessment-questions/${q.id}`, headers: t, payload: { options: [{ id: 'a', text: 'Yes' }, { id: 'b', text: 'No' }], correctOptionId: 'a' } });
    expect((await publish()).json<A>().status).toBe('published');
    // editing a published assessment sends it back to draft for review
    await app.inject({ method: 'PATCH', url: `/api/v1/assessment-questions/${q.id}`, headers: t, payload: { prompt: 'Pick one now' } });
    expect((await app.inject({ url: `/api/v1/assessments/${a.id}`, headers: t })).json<{ assessment: A }>().assessment.status).toBe('draft');
  });

  it('AI: only on request, grounded in the section, with the teacher request delimited', async () => {
    const { app, provider, queue, t, section, setReply } = await setup();
    setReply(JSON.stringify(ASSESSMENT_PLAN));
    const res = await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/assessments/generate`, headers: t, payload: { instructions: 'Focus on everyday examples', questionCount: 2, types: ['multiple_choice', 'essay'] } });
    expect(res.statusCode).toBe(202);
    expect(res.json<A>()).toMatchObject({ status: 'generating', source: 'ai' });
    await queue.idle();
    const detail = (await app.inject({ url: `/api/v1/assessments/${res.json<A>().id}`, headers: t })).json<{ assessment: A; questions: { type: string; correctOptionId: string | null; rubric: string | null }[] }>();
    expect(detail.assessment).toMatchObject({ status: 'draft', title: 'Inertia quiz', questionCount: 2 });
    expect(detail.questions.map((q) => q.type)).toEqual(['multiple_choice', 'essay']);
    const req = provider.calls.at(-1) as LlmRequest;
    expect(req.messages[0]?.content).toContain('<teacher_request>\nFocus on everyday examples');
    expect(req.messages[0]?.content).toContain('Inertia keeps objects moving.');
    expect(req.system).not.toContain('everyday examples');
  });

  it('AI: drops question types that were not requested and fails safely on invalid output', async () => {
    const { app, queue, t, section, setReply } = await setup();
    setReply(JSON.stringify(ASSESSMENT_PLAN));
    const only = (await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/assessments/generate`, headers: t, payload: { questionCount: 5, types: ['multiple_choice'] } })).json<A>();
    await queue.idle();
    expect((await app.inject({ url: `/api/v1/assessments/${only.id}`, headers: t })).json<{ assessment: A }>().assessment.questionCount).toBe(1);

    setReply(JSON.stringify({ title: 'x', questions: [{ type: 'multiple_choice', prompt: 'No key', options: [{ id: 'a', text: 'A' }], correctOptionId: 'z', expectedAnswer: null, rubric: null, points: 1 }] }));
    const bad = (await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/assessments/generate`, headers: t, payload: {} })).json<A>();
    await queue.idle();
    expect((await app.inject({ url: `/api/v1/assessments/${bad.id}`, headers: t })).json<{ assessment: A }>().assessment).toMatchObject({ status: 'failed', lastError: 'AI_INVALID_OUTPUT', questionCount: 0 });
  });
});
