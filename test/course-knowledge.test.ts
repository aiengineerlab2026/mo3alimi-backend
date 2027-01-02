import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { courseLessons, courseMembers, courses, learningResults, learningSessions, llmSettings, partEmbeddings, teachingParts, users } from '../src/db/schema.js';
import type { LlmRequest } from '../src/modules/ai/llm.js';
import { must } from '../src/shared/http/errors.js';
import { inlineJobs } from '../src/shared/jobs.js';
import { createUser, db, fakeEmbedder, fakeProvider, login, makeApp, resetDbBeforeEach } from './helpers.js';

resetDbBeforeEach();

const idOf = async (username: string) => must((await db.select({ id: users.id }).from(users).where(eq(users.username, username)))[0]).id;

async function courseWithParts(ownerId: string, title: string, parts: { title: string; content: string }[]) {
  const c = must((await db.insert(courses).values({ ownerId, title, language: 'en', visibility: 'public', status: 'published' }).returning())[0]);
  const l = must((await db.insert(courseLessons).values({ courseId: c.id, position: 0, title: `${title} lesson`, status: 'ready' }).returning())[0]);
  await db.insert(teachingParts).values(parts.map((p, position) => ({ lessonId: l.id, position, type: position === 0 ? 'concept' : 'exercise', ...p, question: 'Which one?', options: [{ id: 'a', text: 'SECRET-OPTION' }], correctFeedback: 'SECRET-FEEDBACK' })));
  return { courseId: c.id, lessonId: l.id };
}

describe('assistant course knowledge', () => {
  it('lists every part with the learner’s own results, retrieves parts by meaning, and only from their courses', async () => {
    const gemini = fakeProvider('gemini-flash');
    const embedder = fakeEmbedder();
    const app = await makeApp({}, [gemini, fakeProvider('gpt-sol', { ready: false })], inlineJobs(), embedder);
    await db.insert(llmSettings).values({ id: 1, activeModelKey: 'gemini-flash' });
    await createUser('teacher', 'tea');
    await createUser('student', 'stu');
    const [tea, stu] = [await idOf('tea'), await idOf('stu')];
    const titles = Array.from({ length: 19 }, (_, i) => ({ title: `Step ${i + 1}`, content: i === 12 ? 'Arrays show groups as rows of dots.' : `Counting idea number ${i + 1}.` }));
    const maths = await courseWithParts(tea, 'Mathematics', titles);
    await courseWithParts(tea, 'Hidden chemistry', [{ title: 'Secret reaction', content: 'Arrays of atoms and dots of electrons.' }]);
    await db.insert(courseMembers).values({ courseId: maths.courseId, userId: stu });
    const [session] = await db.insert(learningSessions).values({ userId: stu, courseId: maths.courseId, lessonId: maths.lessonId, kind: 'student', source: 'saved', status: 'active', partIndex: 2 }).returning();
    await db.insert(learningResults).values([
      { sessionId: must(session).id, lessonId: maths.lessonId, partIndex: 0, partTitle: 'Step 1', comprehension: 'understood', correct: true },
      { sessionId: must(session).id, lessonId: maths.lessonId, partIndex: 1, partTitle: 'Step 2', comprehension: 'partial', correct: false },
    ]);

    const h = await login(app, 'stu');
    const c = (await app.inject({ method: 'POST', url: '/api/v1/conversations', headers: h })).json<{ id: string }>();
    await app.inject({ method: 'POST', url: `/api/v1/conversations/${c.id}/messages`, headers: h, payload: { content: 'Explain arrays with rows of dots' } });
    const sent = (gemini.calls.at(-1) as LlmRequest).messages.map((m) => m.content).join('\n');

    // The whole outline, all 19 parts, with this learner's results.
    expect(sent).toContain('Course "Mathematics" (you take it: your result on each part):');
    expect(sent).toContain('lesson 1 "Mathematics lesson" (19 parts, numbered 1 to 19 in lesson order):');
    expect(sent).toContain('part 1. Step 1 — understood, question correct');
    expect(sent).toContain('part 2. Step 2 — partly understood, question wrong');
    expect(sent).toContain('part 19. Step 19 — not reached yet');
    // RAG: the nearest part comes back with its place in the course.
    expect(sent).toContain('[Course "Mathematics", lesson 1 "Mathematics lesson", part 13 "Step 13"]\nArrays show groups as rows of dots.');
    // Never another course's parts (it is public, so <platform> may name it), never answer options or feedback.
    const knowledge = sent.slice(sent.indexOf('<course_outline>'), sent.indexOf('</course_outline>')) + sent.slice(sent.indexOf('<course_content>'), sent.indexOf('</course_content>'));
    expect(knowledge).not.toContain('Hidden chemistry');
    expect(sent).not.toContain('Secret reaction');
    expect(sent).not.toContain('SECRET-OPTION');
    expect(sent).not.toContain('SECRET-FEEDBACK');
    // Embedded once: a second question embeds only the question, not the parts again.
    expect(await db.select().from(partEmbeddings)).toHaveLength(19);
    const before = embedder.calls.length;
    await app.inject({ method: 'POST', url: `/api/v1/conversations/${c.id}/messages`, headers: h, payload: { content: 'And step 5?' } });
    expect(embedder.calls.slice(before).map((x) => x.task)).toEqual(['query']);
    await app.close();
  }, 20_000);
});
