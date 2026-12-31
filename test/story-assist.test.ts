import { describe, expect, it } from 'vitest';
import { courseDocuments, llmSettings, users } from '../src/db/schema.js';
import type { LlmRequest } from '../src/modules/ai/llm.js';
import { LESSON_STORY_ASSIST_SYSTEM_PROMPT } from '../src/modules/courses/lesson-generation-prompts.js';
import { inlineJobs } from '../src/shared/jobs.js';
import { createUser, db, fakeEmbedder, fakeProvider, login, makeApp, resetDbBeforeEach } from './helpers.js';
import { eq } from 'drizzle-orm';

resetDbBeforeEach();

describe('lesson story draft', () => {
  it('grounds a long document by retrieving passages matching the description, scoped to the course', async () => {
    const provider = fakeProvider('gemini-flash', { reply: () => JSON.stringify({ story: 'Ask the student why leaves are green, then follow the light into the leaf.' }) });
    const app = await makeApp({}, [provider, fakeProvider('gpt-sol', { ready: false })], inlineJobs(), fakeEmbedder());
    await db.insert(llmSettings).values({ id: 1, activeModelKey: 'gemini-flash' });
    await createUser('teacher', 'teacher1');
    await createUser('teacher', 'teacher2');
    const t = await login(app, 'teacher1');
    const course = (await app.inject({ method: 'POST', url: '/api/v1/courses', headers: t, payload: { title: 'Biology', language: 'en', audience: { targetAudience: 'Grade 8' } } })).json<{ id: string }>();
    const [owner] = await db.select({ id: users.id }).from(users).where(eq(users.username, 'teacher1'));
    // ~60k characters of filler with the relevant page near the end: sending the start alone would miss it.
    const filler = Array.from({ length: 30 }, (_, i) => `Page ${i + 1} about rocks and minerals. `.repeat(50));
    const units = [...filler.slice(0, 28), 'Photosynthesis: chlorophyll in the leaf captures light to make glucose.', ...filler.slice(28)];
    const [doc] = await db
      .insert(courseDocuments)
      .values({ courseId: course.id, uploadedBy: owner?.id ?? '', fileName: 'book.txt', kind: 'txt', sizeBytes: 1, sha256: 'x', status: 'ready', unitCount: units.length, units })
      .returning({ id: courseDocuments.id });
    const ask = (headers: Record<string, string>) =>
      app.inject({ method: 'POST', url: `/api/v1/courses/${course.id}/lesson-assist`, headers, payload: { task: 'story', description: 'Teach photosynthesis and chlorophyll in the leaf.', documentIds: [doc?.id], sourceMode: 'references_only' } });
    expect((await ask(await login(app, 'teacher2'))).statusCode).toBe(404);
    const res = await ask(t);
    expect(res.statusCode).toBe(200);
    const sent = (provider.calls.find((c) => (c as LlmRequest).system === LESSON_STORY_ASSIST_SYSTEM_PROMPT) as LlmRequest | undefined)?.messages[0]?.content ?? '';
    expect(sent).toContain('<teacher_request>\nTeach photosynthesis');
    expect(sent).toContain('chlorophyll in the leaf captures light');
    expect(sent.length).toBeLessThan(50_000);
  });

  it('uses both reference documents and the files shown during the lesson, marking what students see', async () => {
    const provider = fakeProvider('gemini-flash', { reply: () => JSON.stringify({ story: 'Ask the student how a frog jumps along a number line.' }) });
    const app = await makeApp({}, [provider, fakeProvider('gpt-sol', { ready: false })], inlineJobs(), fakeEmbedder());
    await db.insert(llmSettings).values({ id: 1, activeModelKey: 'gemini-flash' });
    await createUser('teacher', 'teacher1');
    const t = await login(app, 'teacher1');
    const course = (await app.inject({ method: 'POST', url: '/api/v1/courses', headers: t, payload: { title: 'Maths', language: 'en', audience: { targetAudience: 'Grade 3' } } })).json<{ id: string }>();
    const [owner] = await db.select({ id: users.id }).from(users).where(eq(users.username, 'teacher1'));
    const base = { courseId: course.id, uploadedBy: owner?.id ?? '', sizeBytes: 1, sha256: 'x', status: 'ready' as const, unitCount: 1 };
    const [book] = await db.insert(courseDocuments).values({ ...base, fileName: 'book.txt', kind: 'txt', units: ['Multiplication is repeated addition.'] }).returning({ id: courseDocuments.id });
    const [deck] = await db
      .insert(courseDocuments)
      .values({ ...base, fileName: 'jumps.pptx', kind: 'pptx', units: ['3 x 4 = ?'], visualNotes: ['A boy jumps 3 steps at a time to 12 on a number line.'] })
      .returning({ id: courseDocuments.id });
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/courses/${course.id}/lesson-assist`,
      headers: t,
      payload: { task: 'story', description: 'Teach 3 x 4 as jumps.', documentIds: [book?.id, deck?.id], shownIds: [deck?.id], sourceMode: 'references_and_general' },
    });
    expect(res.statusCode).toBe(200);
    const sent = (provider.calls.find((c) => (c as LlmRequest).system === LESSON_STORY_ASSIST_SYSTEM_PROMPT) as LlmRequest | undefined)?.messages[0]?.content ?? '';
    expect(sent).toMatch(/source="book\.txt · 1">\nMultiplication is repeated addition/);
    expect(sent).toMatch(/source="jumps\.pptx · 1" visual="true">\n3 x 4 = \?\n\[On screen: A boy jumps 3 steps at a time to 12 on a number line\.\]/);
    expect(sent).not.toMatch(/book\.txt[^>]*visual/);
  });
});
