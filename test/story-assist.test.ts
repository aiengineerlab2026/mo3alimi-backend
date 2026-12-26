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
});
