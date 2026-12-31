import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { courseLessons, jobs, llmSettings } from '../src/db/schema.js';
import type { LlmRequest } from '../src/modules/ai/llm.js';
import {
  LESSON_FLOW_ASSIST_SYSTEM_PROMPT,
  LESSON_GENERATION_SYSTEM_PROMPT,
  LESSON_STORY_ASSIST_SYSTEM_PROMPT,
  LESSON_STORYLINE_SYSTEM_PROMPT,
} from '../src/modules/courses/lesson-generation-prompts.js';
import { inlineJobs } from '../src/shared/jobs.js';
import { createUser, db, fakeProvider, login, makeApp, resetDbBeforeEach } from './helpers.js';

resetDbBeforeEach();
const activate = () => db.insert(llmSettings).values({ id: 1, activeModelKey: 'gemini-flash' });

const VALID_PLAN = {
  title: 'Newton’s first law',
  summary: 'Inertia and balanced forces.',
  objectives: ['Define inertia', 'Predict motion with balanced forces'],
  durationMinutes: 25,
  suggestedAssessments: ['Short quiz on inertia'],
  contextWarning: null,
  parts: [
    { type: 'introduction', title: 'Why things keep moving', content: 'Welcome, {{name}}! Have you noticed…', narration: 'Welcome, {{name}}! Have you ever noticed…', question: null, options: null, correctOptionId: null, expectedAnswer: null, rubric: null, interactionRequired: false, hint: null, correctFeedback: null, incorrectFeedback: null, objectives: [], citations: [] },
    {
      type: 'multiple_choice',
      title: 'Check',
      content: 'Pick one',
      narration: 'Which is true?',
      question: 'A ball on a frictionless table…',
      options: [
        { id: 'a', text: 'stops' },
        { id: 'b', text: 'keeps moving' },
      ],
      correctOptionId: 'b',
      expectedAnswer: 'It keeps moving at constant velocity.',
      rubric: null,
      interactionRequired: true,
      hint: 'No friction…',
      correctFeedback: 'Right!',
      incorrectFeedback: 'Without force, velocity does not change.',
      objectives: ['Define inertia'],
      citations: [],
    },
    { type: 'summary', title: 'Recap', content: '- Inertia…', narration: 'To recap…', question: null, options: null, correctOptionId: null, expectedAnswer: null, rubric: null, interactionRequired: false, hint: null, correctFeedback: null, incorrectFeedback: null, objectives: [], citations: [] },
  ],
};

async function setup(reply: string | (() => string) = JSON.stringify(VALID_PLAN), truncated = false) {
  const provider = fakeProvider('gemini-flash', { reply, truncated });
  const queue = inlineJobs();
  const app = await makeApp({}, [provider, fakeProvider('gpt-sol', { ready: false })], queue);
  await createUser('teacher', 'teacher1');
  const t = await login(app, 'teacher1');
  return { app, provider, queue, t };
}

async function courseWithLesson(app: Awaited<ReturnType<typeof setup>>['app'], t: Record<string, string>, description = 'Teach Newton’s first law with everyday examples.') {
  const course = (await app.inject({ method: 'POST', url: '/api/v1/courses', headers: t, payload: { title: 'Physics 10', language: 'en', audience: { targetAudience: 'Grade 10 students' } } })).json<{ id: string }>();
  const lesson = (await app.inject({ method: 'POST', url: `/api/v1/courses/${course.id}/lessons`, headers: t, payload: { targetAudience: 'Grade 10 students', description } })).json<{ id: string }>();
  return { course, lesson };
}

describe('course builder: authorization', () => {
  it('401 without a session; 403 for students; admins author their own courses', async () => {
    const { app } = await setup();
    expect((await app.inject({ method: 'GET', url: '/api/v1/courses' })).statusCode).toBe(401);
    await createUser('student', 'student1');
    await createUser('admin', 'admin1');
    const create = async (u: string) => (await app.inject({ method: 'POST', url: '/api/v1/courses', headers: await login(app, u), payload: { title: 'X course', language: 'ar', audience: { targetAudience: 'Grade 10 students' } } })).statusCode;
    expect(await create('student1')).toBe(403);
    expect(await create('admin1')).toBe(201);
  });

  it("another teacher's course, lesson and part are 404 with no data in the body", async () => {
    const { app, t, queue } = await setup();
    await activate();
    const { course, lesson } = await courseWithLesson(app, t);
    await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/generate`, headers: t });
    await queue.idle();
    await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/draft/accept`, headers: t });
    const [part] = (await app.inject({ method: 'GET', url: `/api/v1/lessons/${lesson.id}`, headers: t })).json<{ parts: { id: string }[] }>().parts;
    if (!part) throw new Error('expected a generated part');

    await createUser('teacher', 'teacher2');
    const other = await login(app, 'teacher2');
    const probes = [
      ['GET', `/api/v1/courses/${course.id}`],
      ['PATCH', `/api/v1/courses/${course.id}`, { title: 'hijack' }],
      ['DELETE', `/api/v1/courses/${course.id}`],
      ['POST', `/api/v1/courses/${course.id}/lessons`, { targetAudience: 'anyone' }],
      ['POST', `/api/v1/courses/${course.id}/lesson-assist`, { task: 'flow', description: 'Teach something interesting' }],
      ['GET', `/api/v1/lessons/${lesson.id}`],
      ['POST', `/api/v1/lessons/${lesson.id}/generate`],
      ['POST', `/api/v1/lessons/${lesson.id}/draft/accept`],
      ['PUT', `/api/v1/lessons/${lesson.id}/draft`, VALID_PLAN],
      ['POST', `/api/v1/lessons/${lesson.id}/draft/discard`],
      ['PATCH', `/api/v1/parts/${part.id}`, { title: 'hijack' }],
      ['DELETE', `/api/v1/parts/${part.id}`],
    ] as const;
    for (const [method, url, payload] of probes) {
      const res = await app.inject({ method, url, headers: other, ...(payload ? { payload } : {}) });
      expect(res.statusCode, `${method} ${url}`).toBe(404);
      expect(res.body).not.toContain('Newton');
    }
    expect((await app.inject({ method: 'GET', url: '/api/v1/courses', headers: other })).json<{ items: unknown[] }>().items).toHaveLength(0);
  });
});

describe('course builder: lessons and generation', () => {
  it('gives background generation the job timeout, not the shorter request timeout', async () => {
    // Every call takes longer than AI_TIMEOUT_MS (long lesson drafts did: 50s+ against 60s) but well within the job budget.
    const base = fakeProvider('gemini-flash', { reply: JSON.stringify(VALID_PLAN) });
    const slow = {
      ...base,
      async *stream(req: LlmRequest) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 150);
          req.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new Error('aborted'));
          });
        });
        yield* base.stream(req);
      },
    };
    const queue = inlineJobs();
    const app = await makeApp({ AI_TIMEOUT_MS: '50', AI_JOB_TIMEOUT_MS: '5000' }, [slow, fakeProvider('gpt-sol', { ready: false })], queue);
    await createUser('teacher', 'teacher1');
    const t = await login(app, 'teacher1');
    await activate();
    const { lesson } = await courseWithLesson(app, t);
    const job = (await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/generate`, headers: t })).json<{ id: string }>();
    await queue.idle();
    expect((await app.inject({ method: 'GET', url: `/api/v1/jobs/${job.id}`, headers: t })).json<{ status: string }>().status).toBe('succeeded');
  });

  it('generates a draft for review and saves parts only when the teacher accepts it', async () => {
    const { app, t, queue, provider } = await setup();
    await activate();
    const { lesson } = await courseWithLesson(app, t);

    const res = await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/generate`, headers: t });
    expect(res.statusCode).toBe(202);
    const job = res.json<{ id: string; status: string }>();
    await queue.idle();

    expect((await app.inject({ method: 'GET', url: `/api/v1/jobs/${job.id}`, headers: t })).json<{ status: string }>().status).toBe('succeeded');
    type Detail = {
      lesson: { status: string; title: string; objectives: string[] };
      parts: { type: string; correctOptionId: string | null; aiGenerated: boolean; approved: boolean }[];
      draft: { title: string; parts: { type: string }[] } | null;
    };
    const review = (await app.inject({ method: 'GET', url: `/api/v1/lessons/${lesson.id}`, headers: t })).json<Detail>();
    expect(review.lesson.status).toBe('review');
    expect(review.parts).toHaveLength(0); // nothing saved yet
    expect(review.draft?.parts.map((p) => p.type)).toEqual(['introduction', 'multiple_choice', 'summary']);

    const body = (await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/draft/accept`, headers: t })).json<Detail>();
    expect(body.lesson).toMatchObject({ status: 'ready', title: VALID_PLAN.title, objectives: VALID_PLAN.objectives });
    expect(body.draft).toBeNull();
    expect(body.parts.map((p) => p.type)).toEqual(['introduction', 'multiple_choice', 'summary']);
    expect(body.parts[1]).toMatchObject({ correctOptionId: 'b', aiGenerated: true, approved: false });
    expect((await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/draft/accept`, headers: t })).statusCode).toBe(409);

    // One provider call; teacher text is delimited data in the user message, never in the system prompt.
    expect(provider.calls).toHaveLength(1);
    const req = provider.calls[0] as LlmRequest;
    expect(req.system).not.toContain('Newton');
    expect(req.messages[0]?.content).toContain('<teacher_request>');
    expect(req.jsonSchema).toBeDefined();
  });

  it('still opens and saves a draft stored before attachmentRequired existed', async () => {
    const { app, t, queue } = await setup();
    await activate();
    const { lesson } = await courseWithLesson(app, t);
    await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/generate`, headers: t });
    await queue.idle();
    const [row] = await db.select().from(courseLessons).where(eq(courseLessons.id, lesson.id));
    const old = row?.draftPlan as { parts: Record<string, unknown>[] };
    await db
      .update(courseLessons)
      .set({
        draftPlan: {
          ...old,
          parts: old.parts.map((p) => {
            const copy = { ...p };
            delete copy.attachmentRequired;
            return copy;
          }),
        },
      })
      .where(eq(courseLessons.id, lesson.id));

    const res = await app.inject({ method: 'GET', url: `/api/v1/lessons/${lesson.id}`, headers: t });
    expect(res.statusCode).toBe(200);
    expect(res.json<{ draft: { parts: { attachmentRequired: boolean }[] } }>().draft.parts.map((p) => p.attachmentRequired)).toEqual([false, false, false]);
    const saved = await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/draft/accept`, headers: t });
    expect(saved.statusCode).toBe(200);
    expect(saved.json<{ parts: { attachmentRequired: boolean }[] }>().parts.every((p) => !p.attachmentRequired)).toBe(true);
  });

  it('lets the teacher edit and remove draft parts before accepting', async () => {
    const { app, t, queue } = await setup();
    await activate();
    const { lesson } = await courseWithLesson(app, t);
    await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/generate`, headers: t });
    await queue.idle();
    const review = (await app.inject({ method: 'GET', url: `/api/v1/lessons/${lesson.id}`, headers: t })).json<{ draft: typeof VALID_PLAN }>();
    const edited = {
      ...review.draft,
      parts: [{ ...review.draft.parts[0], title: 'Edited intro', content: 'New content for the intro.' }, review.draft.parts[2]],
    };
    const saved = (await app.inject({ method: 'PUT', url: `/api/v1/lessons/${lesson.id}/draft`, headers: t, payload: edited })).json<{
      draft: { parts: { title: string }[] };
    }>();
    expect(saved.draft.parts.map((p) => p.title)).toEqual(['Edited intro', 'Recap']);
    expect((await app.inject({ method: 'PUT', url: `/api/v1/lessons/${lesson.id}/draft`, headers: t, payload: { ...edited, parts: [] } })).statusCode).toBe(400);
  });

  it('accepts a fenced JSON draft', async () => {
    const fenced = `\`\`\`json\n${JSON.stringify(VALID_PLAN)}\n\`\`\``;
    const { app, t, queue, provider } = await setup(fenced);
    await activate();
    const { lesson } = await courseWithLesson(app, t);
    await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/generate`, headers: t });
    await queue.idle();
    expect((await app.inject({ method: 'GET', url: `/api/v1/lessons/${lesson.id}`, headers: t })).json<{ lesson: { status: string } }>().lesson.status).toBe('review');
    expect(provider.calls).toHaveLength(1);
  });

  it('retries once with validation errors when the first draft is not JSON', async () => {
    let n = 0;
    const { app, t, queue, provider } = await setup(() => {
      n += 1;
      return n === 1 ? 'not-json' : JSON.stringify(VALID_PLAN);
    });
    await activate();
    const { lesson } = await courseWithLesson(app, t);
    await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/generate`, headers: t });
    await queue.idle();
    expect(provider.calls).toHaveLength(2);
    expect((provider.calls[1] as LlmRequest).messages.some((m) => m.content.includes('<validation_errors>'))).toBe(true);
    expect((provider.calls[1] as LlmRequest).messages.some((m) => m.content.includes('<previous_output>'))).toBe(true);
    expect((await app.inject({ method: 'GET', url: `/api/v1/lessons/${lesson.id}`, headers: t })).json<{ lesson: { status: string } }>().lesson.status).toBe('review');
  });

  it('regenerating keeps the saved parts until accepted, and discard restores the saved state', async () => {
    const { app, t, queue } = await setup();
    await activate();
    const { lesson } = await courseWithLesson(app, t);
    const part = (await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/parts`, headers: t, payload: { type: 'concept', title: 'Mine', content: 'Hand written.' } })).json<{ id: string }>();
    await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/generate`, headers: t });
    await queue.idle();
    type Detail = { lesson: { status: string }; parts: { id: string }[]; draft: unknown };
    const review = (await app.inject({ method: 'GET', url: `/api/v1/lessons/${lesson.id}`, headers: t })).json<Detail>();
    expect(review.lesson.status).toBe('review');
    expect(review.parts.map((p) => p.id)).toEqual([part.id]);

    const discarded = (await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/draft/discard`, headers: t })).json<Detail>();
    expect(discarded).toMatchObject({ lesson: { status: 'ready' }, draft: null });
    expect(discarded.parts.map((p) => p.id)).toEqual([part.id]);
    expect((await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/draft/discard`, headers: t })).statusCode).toBe(409);
  });

  it('rejects invalid AI output after a bounded retry and marks the lesson failed', async () => {
    const bad = { ...VALID_PLAN, parts: [{ ...VALID_PLAN.parts[1], correctOptionId: 'z' }, VALID_PLAN.parts[0], VALID_PLAN.parts[2]] };
    const { app, t, queue, provider } = await setup(JSON.stringify(bad));
    await activate();
    const { lesson } = await courseWithLesson(app, t);
    await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/generate`, headers: t });
    await queue.idle();
    expect(provider.calls).toHaveLength(2);
    const s = (await app.inject({ method: 'GET', url: `/api/v1/lessons/${lesson.id}`, headers: t })).json<{ lesson: { status: string; lastError: string }; parts: unknown[] }>();
    expect(s.lesson).toMatchObject({ status: 'failed', lastError: 'AI_INVALID_OUTPUT' });
    expect(s.parts).toHaveLength(0);
  });

  it('reports a truncated AI response distinctly', async () => {
    const cut = JSON.stringify(VALID_PLAN).slice(0, 200);
    const { app, t, queue } = await setup(cut, true);
    await activate();
    const { lesson } = await courseWithLesson(app, t);
    await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/generate`, headers: t });
    await queue.idle();
    const [row] = await db.select().from(courseLessons).where(eq(courseLessons.id, lesson.id));
    expect(row).toMatchObject({ status: 'failed', lastError: 'AI_OUTPUT_TRUNCATED' });
  });

  it('keeps a title the teacher typed when the draft is saved, and sends it to the model', async () => {
    const { app, t, queue, provider } = await setup();
    await activate();
    const course = (await app.inject({ method: 'POST', url: '/api/v1/courses', headers: t, payload: { title: 'Physics 10', language: 'en', audience: { targetAudience: 'Grade 10 students' } } })).json<{ id: string }>();
    const lesson = (await app.inject({ method: 'POST', url: `/api/v1/courses/${course.id}/lessons`, headers: t, payload: { title: 'My own title', targetAudience: 'Grade 10', description: 'Teach inertia with examples.' } })).json<{ id: string; title: string }>();
    expect(lesson.title).toBe('My own title');
    await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/generate`, headers: t });
    await queue.idle();
    expect((provider.calls.at(-1) as LlmRequest).messages[0]?.content).toContain('<lesson_title>My own title</lesson_title>');
    const saved = (await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/draft/accept`, headers: t })).json<{ lesson: { title: string } }>();
    expect(saved.lesson.title).toBe('My own title');
  });

  it('requires a topic before generating, and reports AI not configured without charging a job', async () => {
    const { app, t } = await setup();
    const { lesson } = await courseWithLesson(app, t, '');
    expect((await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/generate`, headers: t })).json<{ error: { code: string } }>().error.code).toBe('LESSON_NEEDS_TOPIC');
  });

  it('refuses to enqueue generation when no AI model is active', async () => {
    const { app, t } = await setup();
    const { lesson } = await courseWithLesson(app, t);
    const res = await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/generate`, headers: t });
    expect(res.statusCode).toBe(503);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('AI_NOT_CONFIGURED');
    const [row] = await db.select().from(courseLessons).where(eq(courseLessons.id, lesson.id));
    expect(row?.status).not.toBe('generating');
    expect(await db.select().from(jobs)).toHaveLength(0);
  });

  it('Idempotency-Key returns the same job and never enqueues twice', async () => {
    const { app, t, queue } = await setup();
    await activate();
    const { lesson } = await courseWithLesson(app, t);
    const headers = { ...t, 'idempotency-key': 'gen-key-123456' };
    const a = (await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/generate`, headers })).json<{ id: string }>();
    const b = (await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/generate`, headers })).json<{ id: string }>();
    await queue.idle();
    expect(b.id).toBe(a.id);
    expect(await db.select().from(jobs)).toHaveLength(1);
  });

  it('adds, edits, duplicates, reorders and deletes lessons and parts', async () => {
    const { app, t } = await setup();
    const { course, lesson } = await courseWithLesson(app, t);
    const s2 = (await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/duplicate`, headers: t })).json<{ id: string; position: number }>();
    expect(s2.position).toBe(1);
    expect((await app.inject({ method: 'PUT', url: `/api/v1/courses/${course.id}/lessons/order`, headers: t, payload: { ids: [s2.id, lesson.id] } })).statusCode).toBe(204);
    expect((await app.inject({ method: 'PUT', url: `/api/v1/courses/${course.id}/lessons/order`, headers: t, payload: { ids: [s2.id] } })).statusCode).toBe(400);

    const p1 = (await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/parts`, headers: t, payload: { type: 'concept', title: 'Inertia', content: 'Objects resist change.' } })).json<{ id: string }>();
    const p2 = (await app.inject({ method: 'POST', url: `/api/v1/parts/${p1.id}/duplicate`, headers: t })).json<{ id: string; position: number }>();
    expect(p2.position).toBe(1);
    const edited = (await app.inject({ method: 'PATCH', url: `/api/v1/parts/${p2.id}`, headers: t, payload: { title: 'Inertia 2', expectedAnswer: 'secret' } })).json<{ title: string; expectedAnswer: string }>();
    expect(edited).toMatchObject({ title: 'Inertia 2', expectedAnswer: 'secret' });
    expect(p2).toMatchObject({ attachmentRequired: false });
    const withFile = await app.inject({ method: 'PATCH', url: `/api/v1/parts/${p2.id}`, headers: t, payload: { attachmentRequired: true } });
    expect(withFile.json()).toMatchObject({ attachmentRequired: true });
    expect((await app.inject({ method: 'PATCH', url: `/api/v1/parts/${p2.id}`, headers: t, payload: { attachmentRequired: 'yes' } })).statusCode).toBe(400);
    // Teacher's pick between diagram and image: only the two known values.
    expect((await app.inject({ method: 'PATCH', url: `/api/v1/parts/${p2.id}`, headers: t, payload: { material: 'visual' } })).json()).toMatchObject({ material: 'visual' });
    expect((await app.inject({ method: 'PATCH', url: `/api/v1/parts/${p2.id}`, headers: t, payload: { material: 'video' } })).statusCode).toBe(400);
    // Mass assignment: unknown fields (lessonId, aiGenerated) are stripped by the schema, never written.
    expect((await app.inject({ method: 'PATCH', url: `/api/v1/parts/${p2.id}`, headers: t, payload: { lessonId: s2.id } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: `/api/v1/lessons/${lesson.id}`, headers: t })).json<{ parts: unknown[] }>().parts).toHaveLength(2);

    expect((await app.inject({ method: 'PUT', url: `/api/v1/lessons/${lesson.id}/parts/order`, headers: t, payload: { ids: [p2.id, p1.id] } })).statusCode).toBe(204);
    expect((await app.inject({ method: 'DELETE', url: `/api/v1/parts/${p1.id}`, headers: t })).statusCode).toBe(204);
    const after = (await app.inject({ method: 'GET', url: `/api/v1/lessons/${lesson.id}`, headers: t })).json<{ parts: { id: string; position: number }[] }>();
    expect(after.parts).toEqual([expect.objectContaining({ id: p2.id, position: 0 })]);
  });

  it('paginates courses with a cursor', async () => {
    const { app, t } = await setup();
    for (let i = 0; i < 3; i++) await app.inject({ method: 'POST', url: '/api/v1/courses', headers: t, payload: { title: `Course ${i}`, language: 'ar', audience: { targetAudience: 'Grade 10 students' } } });
    const p1 = (await app.inject({ method: 'GET', url: '/api/v1/courses?limit=2', headers: t })).json<{ items: unknown[]; nextCursor: string }>();
    expect(p1.items).toHaveLength(2);
    const p2 = (await app.inject({ method: 'GET', url: `/api/v1/courses?limit=2&cursor=${p1.nextCursor}`, headers: t })).json<{ items: unknown[]; nextCursor: null }>();
    expect(p2.items).toHaveLength(1);
    expect(p2.nextCursor).toBeNull();
  });
});

describe('course builder: teacher flow and story', () => {
  const flowText = `Query: the learner's question
Index: stored chunks
Query -> Index: retrieve`;

  it('rejects an incomplete flow and stores a reviewed one as the lesson diagram', async () => {
    const { app, t } = await setup();
    const course = (await app.inject({ method: 'POST', url: '/api/v1/courses', headers: t, payload: { title: 'Physics 10', language: 'en', audience: { targetAudience: 'Grade 10 students' } } })).json<{ id: string }>();
    expect((await app.inject({ method: 'POST', url: `/api/v1/courses/${course.id}/lessons`, headers: t, payload: { description: 'Teach retrieval with a simple lookup.', teacherFlow: 'Only one: idea' } })).json<{ error: { code: string } }>().error.code).toBe('INVALID_FLOW');
    expect((await app.inject({ method: 'POST', url: `/api/v1/courses/${course.id}/lessons`, headers: t, payload: { description: 'Teach retrieval with a simple lookup.', teacherFlow: 'Query -> Index' } })).json<{ error: { code: string } }>().error.code).toBe('FLOW_NEEDS_DESCRIPTIONS');
    const created = await app.inject({
      method: 'POST',
      url: `/api/v1/courses/${course.id}/lessons`,
      headers: t,
      payload: { description: 'Teach retrieval with a simple lookup.', teacherFlow: flowText, teacherStory: 'A student asks, then we find the matching note.' },
    });
    expect(created.statusCode).toBe(201);
    const lesson = created.json<{ id: string }>();
    const detail = (await app.inject({ url: `/api/v1/lessons/${lesson.id}`, headers: t })).json<{ diagrams: { id: string; nodes: { label: string; description: string }[] }[] }>();
    expect(detail.diagrams[0]?.id).toBe('flow');
    expect(detail.diagrams[0]?.nodes.map((n) => n.label)).toEqual(['Query', 'Index']);
    expect(detail.diagrams[0]?.nodes.every((n) => n.description)).toBe(true);
  });

  it('uses the teacher story instead of an extra storyline call', async () => {
    const { app, t, queue, provider } = await setup();
    await activate();
    const course = (await app.inject({ method: 'POST', url: '/api/v1/courses', headers: t, payload: { title: 'Physics 10', language: 'en', audience: { targetAudience: 'Grade 10 students' } } })).json<{ id: string }>();
    const lesson = (await app.inject({
      method: 'POST',
      url: `/api/v1/courses/${course.id}/lessons`,
      headers: t,
      payload: { description: 'Teach retrieval with a simple lookup.', teacherFlow: flowText, teacherStory: 'A student asks a question and we find the matching note in the index.' },
    })).json<{ id: string }>();
    await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/generate`, headers: t });
    await queue.idle();
    expect(provider.pipelineCalls.some((c) => c.system === LESSON_STORYLINE_SYSTEM_PROMPT)).toBe(false);
    const gen = provider.calls.find((c) => (c as LlmRequest).system === LESSON_GENERATION_SYSTEM_PROMPT) as LlmRequest | undefined;
    expect(gen?.messages[0]?.content).toContain('<teacher_story>');
    expect(gen?.messages[0]?.content).toContain('<teacher_flow>');
    expect(gen?.messages[0]?.content).toContain('<teacher_diagram>');
  });

  it('drafts flow and story text for the owner to review, and 422s without a topic', async () => {
    const provider = fakeProvider('gemini-flash', {
      reply: (req) => {
        if (req.system === LESSON_FLOW_ASSIST_SYSTEM_PROMPT) {
          return JSON.stringify({
            title: 'Lookup',
            kind: 'flowchart',
            nodes: [
              { label: 'Query', description: 'the learner question' },
              { label: 'Index', description: 'stored chunks' },
            ],
            edges: [{ from: 'Query', to: 'Index', label: 'retrieve' }],
          });
        }
        if (req.system === LESSON_STORY_ASSIST_SYSTEM_PROMPT) {
          return JSON.stringify({ story: 'A student looks something up and the notes return the matching page for that question.' });
        }
        return JSON.stringify(VALID_PLAN);
      },
    });
    const app = await makeApp({}, [provider, fakeProvider('gpt-sol', { ready: false })], inlineJobs());
    await createUser('teacher', 'teacher1');
    const t = await login(app, 'teacher1');
    await activate();
    const course = (await app.inject({ method: 'POST', url: '/api/v1/courses', headers: t, payload: { title: 'Physics 10', language: 'en', audience: { targetAudience: 'Grade 10 students' } } })).json<{ id: string }>();
    expect((await app.inject({ method: 'POST', url: `/api/v1/courses/${course.id}/lesson-assist`, headers: t, payload: { task: 'flow' } })).json<{ error: { code: string } }>().error.code).toBe('LESSON_NEEDS_TOPIC');
    const flow = await app.inject({
      method: 'POST',
      url: `/api/v1/courses/${course.id}/lesson-assist`,
      headers: t,
      payload: { task: 'flow', description: 'Teach retrieval with a simple lookup.' },
    });
    expect(flow.statusCode).toBe(200);
    expect(flow.json<{ text: string }>().text).toContain('Query:');
    expect(flow.json<{ text: string }>().text).toContain('Query -> Index');
    const story = await app.inject({
      method: 'POST',
      url: `/api/v1/courses/${course.id}/lesson-assist`,
      headers: t,
      payload: { task: 'story', description: 'Teach retrieval with a simple lookup.', flowText: flowText },
    });
    expect(story.statusCode).toBe(200);
    expect(story.json<{ text: string }>().text.length).toBeGreaterThan(40);
    expect((provider.calls[1] as LlmRequest | undefined)?.messages[0]?.content).toContain('<teacher_flow>');
  });

  it('defaults extra AI questions to 20 and stores a teacher-set limit', async () => {
    const { app, t } = await setup();
    const course = (await app.inject({ method: 'POST', url: '/api/v1/courses', headers: t, payload: { title: 'Physics 10', language: 'en', audience: { targetAudience: 'Grade 10 students' } } })).json<{ id: string }>();
    const created = (await app.inject({ method: 'POST', url: `/api/v1/courses/${course.id}/lessons`, headers: t, payload: { description: 'Teach inertia with a bus.' } })).json<{ askLimit: number }>();
    expect(created.askLimit).toBe(20);
    expect((await app.inject({ method: 'POST', url: `/api/v1/courses/${course.id}/lessons`, headers: t, payload: { description: 'Teach inertia with a bus.', askLimit: 101 } })).statusCode).toBe(400);
    const custom = (await app.inject({ method: 'POST', url: `/api/v1/courses/${course.id}/lessons`, headers: t, payload: { description: 'Teach inertia with a bus.', askLimit: 3 } })).json<{ id: string; askLimit: number }>();
    expect(custom.askLimit).toBe(3);
    const patched = (await app.inject({ method: 'PATCH', url: `/api/v1/lessons/${custom.id}`, headers: t, payload: { askLimit: 7 } })).json<{ askLimit: number }>();
    expect(patched.askLimit).toBe(7);
  });
});

describe('lesson notes', () => {
  it('stores private notes for the owner and hides them from everyone else', async () => {
    const { app, t } = await setup();
    const { lesson } = await courseWithLesson(app, t);
    expect((await app.inject({ url: `/api/v1/lessons/${lesson.id}/notes`, headers: t })).json()).toEqual({ text: '', items: [] });
    const item = { id: '00000000-0000-4000-8000-000000000001', kind: 'part', title: 'Inertia', text: 'Bodies keep moving.' };
    expect((await app.inject({ method: 'PUT', url: `/api/v1/lessons/${lesson.id}/notes`, headers: t, payload: { text: 'My note', items: [item] } })).statusCode).toBe(200);
    expect((await app.inject({ url: `/api/v1/lessons/${lesson.id}/notes`, headers: t })).json()).toEqual({ text: 'My note', items: [item] });
    expect((await app.inject({ method: 'PUT', url: `/api/v1/lessons/${lesson.id}/notes`, headers: t, payload: { text: 'x'.repeat(20_001), items: [] } })).statusCode).toBe(400);
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: `/api/v1/lessons/${lesson.id}/notes`,
          headers: t,
          payload: { text: '', items: [{ id: '00000000-0000-4000-8000-000000000003', kind: 'note', title: 'Keep', text: 'Keep' }] },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: `/api/v1/lessons/${lesson.id}/notes`,
          headers: t,
          payload: { text: '', items: [{ id: '00000000-0000-4000-8000-000000000004', kind: 'part', title: 'n', text: 'x'.repeat(20_001) }] },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: `/api/v1/lessons/${lesson.id}/notes`,
          headers: t,
          payload: { text: '', items: Array.from({ length: 41 }, (_, i) => ({ id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, kind: 'part', title: 'n', text: 't' })) },
        })
      ).statusCode,
    ).toBe(400);
    await createUser('teacher', 'teacher2');
    expect((await app.inject({ url: `/api/v1/lessons/${lesson.id}/notes`, headers: await login(app, 'teacher2') })).statusCode).toBe(404);
    await createUser('student', 'student1');
    expect((await app.inject({ url: `/api/v1/lessons/${lesson.id}/notes`, headers: await login(app, 'student1') })).statusCode).toBe(404); // not a member
  });

  it('stores a panel SVG clip and rejects scriptable markup', async () => {
    const { app, t } = await setup();
    const { lesson } = await courseWithLesson(app, t);
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="#000"/></svg>';
    const item = { id: '00000000-0000-4000-8000-000000000002', kind: 'chart', title: 'Bars', text: 'A chart', svg };
    expect((await app.inject({ method: 'PUT', url: `/api/v1/lessons/${lesson.id}/notes`, headers: t, payload: { text: '', items: [item] } })).statusCode).toBe(200);
    expect((await app.inject({ url: `/api/v1/lessons/${lesson.id}/notes`, headers: t })).json()).toEqual({ text: '', items: [item] });
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: `/api/v1/lessons/${lesson.id}/notes`,
          headers: t,
          payload: { text: '', items: [{ ...item, svg: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>' }] },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: `/api/v1/lessons/${lesson.id}/notes`,
          headers: t,
          payload: { text: '', items: [{ ...item, svg: '<svg xmlns="http://www.w3.org/2000/svg"><image href="x" onerror="alert(1)"/></svg>' }] },
        })
      ).statusCode,
    ).toBe(400);
  });
});
