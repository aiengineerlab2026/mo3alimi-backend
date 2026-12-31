import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { learningResults, lessonEvaluations, llmSettings } from '../src/db/schema.js';
import type { LlmRequest } from '../src/modules/ai/llm.js';
import { TUTOR_CHAT_SYSTEM_PROMPT } from '../src/modules/tutoring/tutoring.prompts.js';
import { inlineJobs } from '../src/shared/jobs.js';
import { createUser, db, fakeEmbedder, fakeProvider, login, makeApp, resetDbBeforeEach, sseEvents, welcome } from './helpers.js';

resetDbBeforeEach();

const part = (type: string, title: string, extra: object = {}) => welcome({
  type, title, content: `${title} content`, narration: `${title} narration`, question: null, options: null, correctOptionId: null, expectedAnswer: null,
  rubric: null, interactionRequired: false, hint: null, correctFeedback: null, incorrectFeedback: null, objectives: [], citations: [], visuals: [], ...extra,
});
const plan = {
  title: 'Addition', summary: 'summary', objectives: ['Add numbers'], durationMinutes: 10,
  parts: [
    part('introduction', 'Intro'),
    part('multiple_choice', 'Pick', { question: '2 + 3 = ?', options: [{ id: 'a', text: '4' }, { id: 'b', text: '5' }], correctOptionId: 'b', interactionRequired: true }),
    part('open_question', 'Explain', { question: 'What does adding mean?', expectedAnswer: 'SECRET-KEY putting together', interactionRequired: true }),
    part('summary', 'Recap'),
  ],
};
type Session = { id: string; version: number; status: string; part: { index: number } | null; messages: { role: string; text: string }[] };

describe('lesson evaluation', () => {
  it('rates each finished lesson from first answers, judges options by the key, and shares it only with the learner and their teachers', async () => {
    let tutor = JSON.stringify({ reply: 'ok', comprehension: 'understood', nextAction: 'continue' });
    const provider = fakeProvider('gemini-flash', { reply: (req) => (req.system === TUTOR_CHAT_SYSTEM_PROMPT ? tutor : req.messages.some((m) => typeof m.content === 'string' && /<platform>|<students>|<catalog>/.test(m.content)) ? 'ok' : JSON.stringify(plan)) });
    const queue = inlineJobs();
    const app = await makeApp({}, [provider, fakeProvider('gpt-sol', { ready: false })], queue, fakeEmbedder());
    await db.insert(llmSettings).values({ id: 1, activeModelKey: 'gemini-flash' });
    await createUser('teacher', 'teacher1');
    await createUser('student', 'student1');
    await createUser('student', 'student2');
    const [t, s1, s2] = [await login(app, 'teacher1'), await login(app, 'student1'), await login(app, 'student2')];

    // The course grade is optional, set on create, editable, and shown on course cards.
    const c = (await app.inject({ method: 'POST', url: '/api/v1/courses', headers: t, payload: { title: 'Maths', language: 'en', grade: 'Grade 3', audience: { targetAudience: 'Kids' } } })).json<{ id: string; grade: string }>();
    expect(c.grade).toBe('Grade 3');
    const edited = await app.inject({ method: 'PATCH', url: `/api/v1/courses/${c.id}`, headers: t, payload: { grade: 'Grade 4', visibility: 'public' } });
    expect(edited.json<{ grade: string }>().grade).toBe('Grade 4');
    const l = (await app.inject({ method: 'POST', url: `/api/v1/courses/${c.id}/lessons`, headers: t, payload: { targetAudience: '', description: 'Teach addition.' } })).json<{ id: string }>();
    await app.inject({ method: 'POST', url: `/api/v1/lessons/${l.id}/generate`, headers: t });
    await queue.idle();
    await app.inject({ method: 'POST', url: `/api/v1/lessons/${l.id}/draft/accept`, headers: t });
    await app.inject({ method: 'POST', url: `/api/v1/courses/${c.id}/publish`, headers: t, payload: { published: true } });
    const catalog = (await app.inject({ url: '/api/v1/catalog', headers: s1 })).json<{ items: { id: string; grade: string }[] }>();
    expect(catalog.items.find((x) => x.id === c.id)?.grade).toBe('Grade 4');

    const ask = async (who: Record<string, string>) => {
      const conv = (await app.inject({ method: 'POST', url: '/api/v1/conversations', headers: who })).json<{ id: string }>();
      sseEvents((await app.inject({ method: 'POST', url: `/api/v1/conversations/${conv.id}/messages`, headers: who, payload: { content: 'How did I do?' } })).body);
      const last = (provider.calls as LlmRequest[]).at(-1);
      return JSON.stringify([last?.system, last?.messages]);
    };
    await app.inject({ method: 'POST', url: `/api/v1/courses/${c.id}/join`, headers: s1 });
    let v = (await app.inject({ method: 'POST', url: `/api/v1/courses/${c.id}/learn`, headers: s1 })).json<Session>();
    const send = async (body: object) => (v = (await app.inject({ method: 'POST', url: `/api/v1/learning-sessions/${v.id}/turns`, headers: s1, payload: { turnId: `turn-${Math.random().toString(36).slice(2)}`, version: v.version, ...body } })).json<Session>());
    await send({ action: 'understood' });
    // After a single explanation part, the lesson already has a provisional rating.
    expect(await ask(s1)).toContain('unfinished, excellent so far (1 of 1 completed parts understood, no questions answered yet, 2 of 2 questions left)');
    // A wrong option is wrong even when the model calls it understood.
    await send({ action: 'message', text: 'A) 4' });
    expect(v.part?.index).toBe(2);
    // Asked mid-lesson, the evaluation covers only the completed questions, and part by part; answers are kept short.
    const midway = await ask(s1);
    expect(midway).toContain('unfinished, fair so far (0 of 1 completed questions correct, 1 of 2 questions left)');
    expect(midway).toContain('current lesson answers: part 2 \\"Pick\\": incorrect');
    expect(midway).toContain('Keep every answer short');
    // Typed answers: the first judgement counts; a later correct retry does not upgrade it.
    tutor = JSON.stringify({ reply: 'Not quite', comprehension: 'incorrect', nextAction: 'clarify' });
    await send({ action: 'message', text: 'taking away' });
    tutor = JSON.stringify({ reply: 'Yes', comprehension: 'understood', nextAction: 'continue' });
    await send({ action: 'message', text: 'putting together' });
    expect(v.part?.index).toBe(3);
    const results = await db.select().from(learningResults).where(eq(learningResults.sessionId, v.id));
    expect(results.filter((r) => r.correct !== null).map((r) => [r.partIndex, r.correct]).sort()).toEqual([[1, false], [2, false]]);

    // A good advanced question is a bonus; finishing the lesson rates it and tells the learner.
    tutor = JSON.stringify({ reply: 'Great question', comprehension: 'understood', nextAction: 'continue', advancedQuestion: true });
    await send({ action: 'message', text: 'Why does order not matter when adding?' });
    expect(v.status).toBe('finished');
    const [e] = await db.select().from(lessonEvaluations).where(eq(lessonEvaluations.sessionId, v.id));
    expect(e).toMatchObject({ questions: 2, correct: 0, rating: 'fair', advancedQuestions: 1 });
    expect(e?.completedAt).not.toBeNull();
    expect(v.messages.some((m) => m.role === 'tutor' && m.text.includes('**Fair** (0 of 2 questions correct)'))).toBe(true);

    // The learner sees their own evaluation; the teacher sees each member's; another student sees none.
    const mine = (await app.inject({ url: `/api/v1/courses/${c.id}/overview`, headers: s1 })).json<{ progress: { evaluations: { lessonId: string; rating: string }[] } }>();
    expect(mine.progress.evaluations).toEqual([expect.objectContaining({ lessonId: l.id, rating: 'fair', correct: 0, questions: 2, completed: true })]);
    const members = (await app.inject({ url: `/api/v1/courses/${c.id}/members`, headers: t })).json<{ members: { progress: { evaluations: { rating: string }[] } }[] }>();
    expect(members.members[0]?.progress.evaluations[0]?.rating).toBe('fair');
    const other = (await app.inject({ url: `/api/v1/courses/${c.id}/overview`, headers: s2 })).json<{ progress: unknown }>();
    expect(other.progress).toBeNull();
    expect((await app.inject({ url: `/api/v1/courses/${c.id}/members`, headers: s2 })).statusCode).not.toBe(200);

    // First-try analytics: wrong first answers count as wrong even when understood after guidance.
    const an = (await app.inject({ url: `/api/v1/courses/${c.id}/analytics`, headers: t })).json<{ lessons: { firstTryAccuracy: number; questions: { title: string; firstTryAccuracy: number; understoodAccuracy: number; avgAnswers: number }[] }[]; weakest: unknown[] }>();
    expect(an.lessons[0]?.firstTryAccuracy).toBe(0);
    expect(an.lessons[0]?.questions).toEqual([
      expect.objectContaining({ title: 'Pick', firstTryAccuracy: 0, avgAnswers: 1 }),
      expect.objectContaining({ title: 'Explain', firstTryAccuracy: 0, understoodAccuracy: 100, avgAnswers: 2 }),
    ]);
    expect(an.weakest).toHaveLength(2);
    expect((await app.inject({ url: `/api/v1/courses/${c.id}/analytics`, headers: s1 })).statusCode).toBe(403);

    // The AI assistant gets the evaluation as context: the learner's own, and the teacher's (under a tag).
    expect(await ask(s1)).toContain('lesson evaluations: lesson 1 \\"Addition\\": fair (0 of 2 questions correct, asked 1 good advanced question)');
    expect(await ask(t)).toContain('lesson evaluations: lesson 1 \\"Addition\\": fair');
    expect(await ask(s2)).not.toContain('lesson evaluations: ');
  });
});
