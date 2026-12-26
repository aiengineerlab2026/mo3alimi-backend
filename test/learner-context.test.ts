import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { classCourses, classes, classStudents, courseDocuments, courseLessons, courseMembers, courses, documentChunks, exerciseAnswers, exerciseAssignments, exerciseQuestions, exercises, learningSessions, lessonReferences, llmSettings, messages, teachingParts, users } from '../src/db/schema.js';
import type { LlmRequest } from '../src/modules/ai/llm.js';
import { must } from '../src/shared/http/errors.js';
import { createUser, db, fakeEmbedder, fakeProvider, login, makeApp, resetDbBeforeEach, sseEvents } from './helpers.js';

resetDbBeforeEach();

const idOf = async (u: string) => must((await db.select({ id: users.id }).from(users).where(eq(users.username, u)))[0]).id;

describe('student assistant context', () => {
  it('knows the learner’s organizations, classes, courses, tests and course material, never answer keys, open-test questions or other courses', async () => {
    // The model claims 100%; the chart must carry the server's whole-course numbers instead.
    const gemini = fakeProvider('gemini-flash', { reply: () => 'You are on lesson 1.\n```progress\n{"course": "Algebra", "percent": 100, "done": 0, "total": 0}\n```' });
    const embedder = fakeEmbedder();
    const app = await makeApp({}, [gemini], undefined, embedder);
    await db.insert(llmSettings).values({ id: 1, activeModelKey: 'gemini-flash' });
    await createUser('organization', 'org1', { displayName: 'Cedar Academy' });
    await createUser('organization', 'org2', { displayName: 'Birch Academy' });
    await createUser('student', 'stu', { displayName: 'Lina Haddad' });
    await createUser('student', 'other', { displayName: 'Omar Said' });
    const [org, org2, stu, other] = await Promise.all(['org1', 'org2', 'stu', 'other'].map(idOf));

    const [mine] = await db.insert(courses).values({ ownerId: must(org), title: 'Algebra', language: 'en' }).returning();
    const [theirs] = await db.insert(courses).values({ ownerId: must(org2), title: 'Chemistry', language: 'en' }).returning();
    const [cls] = await db.insert(classes).values({ organizationId: must(org), name: 'Grade 7 B' }).returning();
    const [invite] = await db.insert(classes).values({ organizationId: must(org2), name: 'Science club' }).returning();
    await db.insert(classStudents).values([
      { classId: must(cls).id, studentId: must(stu), status: 'active' },
      { classId: must(invite).id, studentId: must(stu), status: 'pending' },
    ]);
    await db.insert(classCourses).values({ classId: must(cls).id, courseId: must(mine).id });
    await db.insert(courseMembers).values([
      { courseId: must(mine).id, userId: must(stu), classId: must(cls).id },
      { courseId: must(theirs).id, userId: must(other) },
    ]);

    // Course material: one chunk in the learner's course, one in a course they did not join.
    for (const [c, text] of [
      [must(mine), 'Linear equations: subtract the same number from both sides to isolate x.'],
      [must(theirs), 'CHEM-ONLY: linear equations of reaction rates and isolate x.'],
    ] as const) {
      const [lesson] = await db.insert(courseLessons).values({ courseId: c.id, title: 'L1', position: 0 }).returning();
      const [doc] = await db.insert(courseDocuments).values({ courseId: c.id, uploadedBy: c.ownerId, fileName: 'a.txt', kind: 'txt', sizeBytes: 1, sha256: c.id, status: 'ready', unitCount: 1 }).returning();
      await db.insert(lessonReferences).values({ lessonId: must(lesson).id, documentId: must(doc).id, fromUnit: 1, toUnit: 1 });
      const [vec] = await embedder.embed([text], 'document', new AbortController().signal);
      await db.insert(documentChunks).values({ courseId: c.id, documentId: must(doc).id, unit: 1, chunkIndex: 0, content: text, embeddingModel: embedder.modelId, embedding: must(vec) });
    }

    // Two lessons of 4 parts each; the learner is on part 2 of lesson 1: 1 of 8 parts, 13% of the course.
    const [first] = await db.select().from(courseLessons).where(eq(courseLessons.courseId, must(mine).id));
    const [second] = await db.insert(courseLessons).values({ courseId: must(mine).id, title: 'L2', position: 1 }).returning();
    for (const l of [must(first), must(second)]) await db.insert(teachingParts).values([0, 1, 2, 3].map((position) => ({ lessonId: l.id, position, type: 'concept', title: `${l.title} part ${position + 1}` })));
    await db.insert(learningSessions).values({ userId: must(stu), courseId: must(mine).id, kind: 'student', lessonId: must(first).id, partIndex: 1 });

    // A finished test with one miss, and an open one.
    const [done] = await db.insert(exercises).values({ ownerId: must(org), courseId: must(mine).id, title: 'Unit test', description: 'x', status: 'assigned' }).returning();
    const [open] = await db.insert(exercises).values({ ownerId: must(org), courseId: must(mine).id, title: 'Final exam', description: 'x', status: 'assigned' }).returning();
    await db.insert(exerciseQuestions).values([
      { exerciseId: must(done).id, position: 0, type: 'short_answer', prompt: 'Solve 2x = 6', expectedAnswer: 'SECRET-KEY-3', rubric: 'SECRET-RUBRIC' },
      { exerciseId: must(done).id, position: 1, type: 'short_answer', prompt: 'Solve x + 1 = 2', expectedAnswer: 'SECRET-KEY-1' },
      { exerciseId: must(open).id, position: 0, type: 'short_answer', prompt: 'OPEN-QUESTION 5x = 10', expectedAnswer: 'SECRET-KEY-2' },
    ]);
    const [a] = await db.insert(exerciseAssignments).values({ exerciseId: must(done).id, studentId: must(stu), status: 'completed', score: 0.5, completedAt: new Date() }).returning();
    await db.insert(exerciseAssignments).values({ exerciseId: must(open).id, studentId: must(stu), status: 'assigned' });
    await db.insert(exerciseAnswers).values([
      { assignmentId: must(a).id, position: 0, answer: '4', score: 0, feedback: 'Divide both sides by 2.' },
      { assignmentId: must(a).id, position: 1, answer: '1', score: 1 },
    ]);

    const h = await login(app, 'stu');
    const c = (await app.inject({ method: 'POST', url: '/api/v1/conversations', headers: h })).json<{ id: string }>();
    const res = await app.inject({ method: 'POST', url: `/api/v1/conversations/${c.id}/messages`, headers: h, payload: { content: 'How do I isolate x in linear equations?' } });
    const req = gemini.calls.at(-1) as LlmRequest;
    const blob = req.messages.map((m) => m.content).join('\n');

    expect(req.system).toContain('never solve or give answers for an exercise or test that is not finished');
    expect(req.system).toContain('give its number and its name together');
    expect(req.system).toContain('reply only with "<record type> not found", e.g. "Student not found"');
    expect(blob).toContain('- Cedar Academy (organization)');
    expect(blob).toContain('class "Grade 7 B"; courses: "Algebra"');
    expect(blob).toContain('class "Science club" (invitation pending');
    expect(blob).toContain('Algebra by Cedar Academy (organization), through your class: progress 13% (1 of 8 parts done); on lesson 1 of 2 "L1", part 2 "L1 part 2"');
    const chart = '```progress\n{"course":"Algebra","percent":13,"done":1,"total":8}\n```';
    expect(sseEvents(res.body).filter((e) => e.event === 'delta').map((e) => (e.data as { text: string }).text).join('')).toContain(chart);
    expect((await db.select({ content: messages.content }).from(messages).where(eq(messages.role, 'assistant')))[0]?.content).toContain(chart);
    expect(req.system).toContain('```progress');
    expect(blob).toContain('average 50% over 1 finished');
    expect(blob).toContain('"Unit test" in "Algebra", 2 questions');
    expect(blob).toContain('missed Q1 "Solve 2x = 6": answered «4»; feedback: Divide both sides by 2.');
    expect(blob).not.toContain('Solve x + 1 = 2'); // answered correctly
    expect(blob).toContain('"Final exam" in "Algebra", 1 questions');
    expect(blob).toContain('open, not started (do not solve it)');
    expect(blob).not.toContain('OPEN-QUESTION'); // open tests never show their questions
    expect(blob).toContain('<course_material>');
    expect(blob).toContain('subtract the same number from both sides');
    expect(blob).not.toContain('CHEM-ONLY'); // retrieval is filtered to the learner's courses
    expect(blob).not.toMatch(/SECRET-|Lina Haddad|Omar Said/); // no keys, rubrics, or names (the learner's own included)
    await app.close();
  });

  it('still answers when course retrieval fails', async () => {
    const gemini = fakeProvider('gemini-flash');
    const broken = { ...fakeEmbedder(), embed: () => Promise.reject(new Error('down')) };
    const app = await makeApp({}, [gemini], undefined, broken);
    await db.insert(llmSettings).values({ id: 1, activeModelKey: 'gemini-flash' });
    await createUser('organization', 'org1');
    await createUser('student', 'stu');
    const [org, stu] = await Promise.all(['org1', 'stu'].map(idOf));
    const [course] = await db.insert(courses).values({ ownerId: must(org), title: 'Algebra', language: 'en' }).returning();
    const [lesson] = await db.insert(courseLessons).values({ courseId: must(course).id, title: 'L1', position: 0 }).returning();
    const [doc] = await db.insert(courseDocuments).values({ courseId: must(course).id, uploadedBy: must(org), fileName: 'a.txt', kind: 'txt', sizeBytes: 1, sha256: 'x', status: 'ready', unitCount: 1 }).returning();
    await db.insert(lessonReferences).values({ lessonId: must(lesson).id, documentId: must(doc).id, fromUnit: 1, toUnit: 1 });
    await db.insert(courseMembers).values({ courseId: must(course).id, userId: must(stu) });
    const h = await login(app, 'stu');
    const c = (await app.inject({ method: 'POST', url: '/api/v1/conversations', headers: h })).json<{ id: string }>();
    const res = await app.inject({ method: 'POST', url: `/api/v1/conversations/${c.id}/messages`, headers: h, payload: { content: 'hi' } });
    expect(res.body).toContain('event: done');
    expect((gemini.calls.at(-1) as LlmRequest).messages.map((m) => m.content).join('\n')).not.toContain('<course_material>');
    await app.close();
  });
});
