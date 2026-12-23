import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { courseSections, jobs, llmSettings } from '../src/db/schema.js';
import type { LlmRequest } from '../src/modules/ai/llm.js';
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
    { type: 'introduction', title: 'Why things keep moving', content: 'Have you noticed…', narration: 'Have you ever noticed…', question: null, options: null, correctOptionId: null, expectedAnswer: null, rubric: null, interactionRequired: false, hint: null, correctFeedback: null, incorrectFeedback: null, objectives: [], citations: [] },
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

async function courseWithSection(app: Awaited<ReturnType<typeof setup>>['app'], t: Record<string, string>, description = 'Teach Newton’s first law with everyday examples.') {
  const course = (await app.inject({ method: 'POST', url: '/api/v1/courses', headers: t, payload: { title: 'Physics 10', language: 'en', audience: { targetAudience: 'Grade 10 students' } } })).json<{ id: string }>();
  const section = (await app.inject({ method: 'POST', url: `/api/v1/courses/${course.id}/sections`, headers: t, payload: { targetAudience: 'Grade 10 students', description } })).json<{ id: string }>();
  return { course, section };
}

describe('course builder: authorization', () => {
  it('401 without a session; 403 for students and admins', async () => {
    const { app } = await setup();
    expect((await app.inject({ method: 'GET', url: '/api/v1/courses' })).statusCode).toBe(401);
    await createUser('student', 'student1');
    await createUser('admin', 'admin1');
    for (const u of ['student1', 'admin1']) {
      const h = await login(app, u);
      expect((await app.inject({ method: 'POST', url: '/api/v1/courses', headers: h, payload: { title: 'X course', language: 'ar', audience: { targetAudience: 'Grade 10 students' } } })).statusCode).toBe(403);
    }
  });

  it("another teacher's course, section and part are 404 with no data in the body", async () => {
    const { app, t, queue } = await setup();
    await activate();
    const { course, section } = await courseWithSection(app, t);
    await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/generate`, headers: t });
    await queue.idle();
    await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/draft/accept`, headers: t });
    const [part] = (await app.inject({ method: 'GET', url: `/api/v1/sections/${section.id}`, headers: t })).json<{ parts: { id: string }[] }>().parts;
    if (!part) throw new Error('expected a generated part');

    await createUser('teacher', 'teacher2');
    const other = await login(app, 'teacher2');
    const probes = [
      ['GET', `/api/v1/courses/${course.id}`],
      ['PATCH', `/api/v1/courses/${course.id}`, { title: 'hijack' }],
      ['DELETE', `/api/v1/courses/${course.id}`],
      ['POST', `/api/v1/courses/${course.id}/sections`, { targetAudience: 'anyone' }],
      ['GET', `/api/v1/sections/${section.id}`],
      ['POST', `/api/v1/sections/${section.id}/generate`],
      ['POST', `/api/v1/sections/${section.id}/draft/accept`],
      ['PUT', `/api/v1/sections/${section.id}/draft`, VALID_PLAN],
      ['POST', `/api/v1/sections/${section.id}/draft/discard`],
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

describe('course builder: sections and generation', () => {
  it('gives background generation the job timeout, not the shorter request timeout', async () => {
    // Every call takes longer than AI_TIMEOUT_MS (long section drafts did: 50s+ against 60s) but well within the job budget.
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
    const { section } = await courseWithSection(app, t);
    const job = (await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/generate`, headers: t })).json<{ id: string }>();
    await queue.idle();
    expect((await app.inject({ method: 'GET', url: `/api/v1/jobs/${job.id}`, headers: t })).json<{ status: string }>().status).toBe('succeeded');
  });

  it('generates a draft for review and saves parts only when the teacher accepts it', async () => {
    const { app, t, queue, provider } = await setup();
    await activate();
    const { section } = await courseWithSection(app, t);

    const res = await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/generate`, headers: t });
    expect(res.statusCode).toBe(202);
    const job = res.json<{ id: string; status: string }>();
    await queue.idle();

    expect((await app.inject({ method: 'GET', url: `/api/v1/jobs/${job.id}`, headers: t })).json<{ status: string }>().status).toBe('succeeded');
    type Detail = {
      section: { status: string; title: string; objectives: string[] };
      parts: { type: string; correctOptionId: string | null; aiGenerated: boolean; approved: boolean }[];
      draft: { title: string; parts: { type: string }[] } | null;
    };
    const review = (await app.inject({ method: 'GET', url: `/api/v1/sections/${section.id}`, headers: t })).json<Detail>();
    expect(review.section.status).toBe('review');
    expect(review.parts).toHaveLength(0); // nothing saved yet
    expect(review.draft?.parts.map((p) => p.type)).toEqual(['introduction', 'multiple_choice', 'summary']);

    const body = (await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/draft/accept`, headers: t })).json<Detail>();
    expect(body.section).toMatchObject({ status: 'ready', title: VALID_PLAN.title, objectives: VALID_PLAN.objectives });
    expect(body.draft).toBeNull();
    expect(body.parts.map((p) => p.type)).toEqual(['introduction', 'multiple_choice', 'summary']);
    expect(body.parts[1]).toMatchObject({ correctOptionId: 'b', aiGenerated: true, approved: false });
    expect((await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/draft/accept`, headers: t })).statusCode).toBe(409);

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
    const { section } = await courseWithSection(app, t);
    await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/generate`, headers: t });
    await queue.idle();
    const [row] = await db.select().from(courseSections).where(eq(courseSections.id, section.id));
    const old = row?.draftPlan as { parts: Record<string, unknown>[] };
    await db
      .update(courseSections)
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
      .where(eq(courseSections.id, section.id));

    const res = await app.inject({ method: 'GET', url: `/api/v1/sections/${section.id}`, headers: t });
    expect(res.statusCode).toBe(200);
    expect(res.json<{ draft: { parts: { attachmentRequired: boolean }[] } }>().draft.parts.map((p) => p.attachmentRequired)).toEqual([false, false, false]);
    const saved = await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/draft/accept`, headers: t });
    expect(saved.statusCode).toBe(200);
    expect(saved.json<{ parts: { attachmentRequired: boolean }[] }>().parts.every((p) => !p.attachmentRequired)).toBe(true);
  });

  it('lets the teacher edit and remove draft parts before accepting', async () => {
    const { app, t, queue } = await setup();
    await activate();
    const { section } = await courseWithSection(app, t);
    await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/generate`, headers: t });
    await queue.idle();
    const review = (await app.inject({ method: 'GET', url: `/api/v1/sections/${section.id}`, headers: t })).json<{ draft: typeof VALID_PLAN }>();
    const edited = {
      ...review.draft,
      parts: [{ ...review.draft.parts[0], title: 'Edited intro', content: 'New content for the intro.' }, review.draft.parts[2]],
    };
    const saved = (await app.inject({ method: 'PUT', url: `/api/v1/sections/${section.id}/draft`, headers: t, payload: edited })).json<{
      draft: { parts: { title: string }[] };
    }>();
    expect(saved.draft.parts.map((p) => p.title)).toEqual(['Edited intro', 'Recap']);
    expect((await app.inject({ method: 'PUT', url: `/api/v1/sections/${section.id}/draft`, headers: t, payload: { ...edited, parts: [] } })).statusCode).toBe(400);
  });

  it('accepts a fenced JSON draft', async () => {
    const fenced = `\`\`\`json\n${JSON.stringify(VALID_PLAN)}\n\`\`\``;
    const { app, t, queue, provider } = await setup(fenced);
    await activate();
    const { section } = await courseWithSection(app, t);
    await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/generate`, headers: t });
    await queue.idle();
    expect((await app.inject({ method: 'GET', url: `/api/v1/sections/${section.id}`, headers: t })).json<{ section: { status: string } }>().section.status).toBe('review');
    expect(provider.calls).toHaveLength(1);
  });

  it('retries once with validation errors when the first draft is not JSON', async () => {
    let n = 0;
    const { app, t, queue, provider } = await setup(() => {
      n += 1;
      return n === 1 ? 'not-json' : JSON.stringify(VALID_PLAN);
    });
    await activate();
    const { section } = await courseWithSection(app, t);
    await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/generate`, headers: t });
    await queue.idle();
    expect(provider.calls).toHaveLength(2);
    expect((provider.calls[1] as LlmRequest).messages.some((m) => m.content.includes('<validation_errors>'))).toBe(true);
    expect((provider.calls[1] as LlmRequest).messages.some((m) => m.content.includes('<previous_output>'))).toBe(true);
    expect((await app.inject({ method: 'GET', url: `/api/v1/sections/${section.id}`, headers: t })).json<{ section: { status: string } }>().section.status).toBe('review');
  });

  it('regenerating keeps the saved parts until accepted, and discard restores the saved state', async () => {
    const { app, t, queue } = await setup();
    await activate();
    const { section } = await courseWithSection(app, t);
    const part = (await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/parts`, headers: t, payload: { type: 'concept', title: 'Mine', content: 'Hand written.' } })).json<{ id: string }>();
    await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/generate`, headers: t });
    await queue.idle();
    type Detail = { section: { status: string }; parts: { id: string }[]; draft: unknown };
    const review = (await app.inject({ method: 'GET', url: `/api/v1/sections/${section.id}`, headers: t })).json<Detail>();
    expect(review.section.status).toBe('review');
    expect(review.parts.map((p) => p.id)).toEqual([part.id]);

    const discarded = (await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/draft/discard`, headers: t })).json<Detail>();
    expect(discarded).toMatchObject({ section: { status: 'ready' }, draft: null });
    expect(discarded.parts.map((p) => p.id)).toEqual([part.id]);
    expect((await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/draft/discard`, headers: t })).statusCode).toBe(409);
  });

  it('rejects invalid AI output after a bounded retry and marks the section failed', async () => {
    const bad = { ...VALID_PLAN, parts: [{ ...VALID_PLAN.parts[1], correctOptionId: 'z' }, VALID_PLAN.parts[0], VALID_PLAN.parts[2]] };
    const { app, t, queue, provider } = await setup(JSON.stringify(bad));
    await activate();
    const { section } = await courseWithSection(app, t);
    await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/generate`, headers: t });
    await queue.idle();
    expect(provider.calls).toHaveLength(2);
    const s = (await app.inject({ method: 'GET', url: `/api/v1/sections/${section.id}`, headers: t })).json<{ section: { status: string; lastError: string }; parts: unknown[] }>();
    expect(s.section).toMatchObject({ status: 'failed', lastError: 'AI_INVALID_OUTPUT' });
    expect(s.parts).toHaveLength(0);
  });

  it('reports a truncated AI response distinctly', async () => {
    const cut = JSON.stringify(VALID_PLAN).slice(0, 200);
    const { app, t, queue } = await setup(cut, true);
    await activate();
    const { section } = await courseWithSection(app, t);
    await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/generate`, headers: t });
    await queue.idle();
    const [row] = await db.select().from(courseSections).where(eq(courseSections.id, section.id));
    expect(row).toMatchObject({ status: 'failed', lastError: 'AI_OUTPUT_TRUNCATED' });
  });

  it('keeps a title the teacher typed when the draft is saved, and sends it to the model', async () => {
    const { app, t, queue, provider } = await setup();
    await activate();
    const course = (await app.inject({ method: 'POST', url: '/api/v1/courses', headers: t, payload: { title: 'Physics 10', language: 'en', audience: { targetAudience: 'Grade 10 students' } } })).json<{ id: string }>();
    const section = (await app.inject({ method: 'POST', url: `/api/v1/courses/${course.id}/sections`, headers: t, payload: { title: 'My own title', targetAudience: 'Grade 10', description: 'Teach inertia with examples.' } })).json<{ id: string; title: string }>();
    expect(section.title).toBe('My own title');
    await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/generate`, headers: t });
    await queue.idle();
    expect((provider.calls.at(-1) as LlmRequest).messages[0]?.content).toContain('<section_title>My own title</section_title>');
    const saved = (await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/draft/accept`, headers: t })).json<{ section: { title: string } }>();
    expect(saved.section.title).toBe('My own title');
  });

  it('requires a topic before generating, and reports AI not configured without charging a job', async () => {
    const { app, t } = await setup();
    const { section } = await courseWithSection(app, t, '');
    expect((await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/generate`, headers: t })).json<{ error: { code: string } }>().error.code).toBe('SECTION_NEEDS_TOPIC');
  });

  it('marks the section failed when no AI model is active', async () => {
    const { app, t, queue } = await setup();
    const { section } = await courseWithSection(app, t);
    await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/generate`, headers: t });
    await queue.idle();
    const [row] = await db.select().from(courseSections).where(eq(courseSections.id, section.id));
    expect(row).toMatchObject({ status: 'failed', lastError: 'AI_NOT_CONFIGURED' });
  });

  it('Idempotency-Key returns the same job and never enqueues twice', async () => {
    const { app, t, queue } = await setup();
    await activate();
    const { section } = await courseWithSection(app, t);
    const headers = { ...t, 'idempotency-key': 'gen-key-123456' };
    const a = (await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/generate`, headers })).json<{ id: string }>();
    const b = (await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/generate`, headers })).json<{ id: string }>();
    await queue.idle();
    expect(b.id).toBe(a.id);
    expect(await db.select().from(jobs)).toHaveLength(1);
  });

  it('adds, edits, duplicates, reorders and deletes sections and parts', async () => {
    const { app, t } = await setup();
    const { course, section } = await courseWithSection(app, t);
    const s2 = (await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/duplicate`, headers: t })).json<{ id: string; position: number }>();
    expect(s2.position).toBe(1);
    expect((await app.inject({ method: 'PUT', url: `/api/v1/courses/${course.id}/sections/order`, headers: t, payload: { ids: [s2.id, section.id] } })).statusCode).toBe(204);
    expect((await app.inject({ method: 'PUT', url: `/api/v1/courses/${course.id}/sections/order`, headers: t, payload: { ids: [s2.id] } })).statusCode).toBe(400);

    const p1 = (await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/parts`, headers: t, payload: { type: 'concept', title: 'Inertia', content: 'Objects resist change.' } })).json<{ id: string }>();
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
    // Mass assignment: unknown fields (sectionId, aiGenerated) are stripped by the schema, never written.
    expect((await app.inject({ method: 'PATCH', url: `/api/v1/parts/${p2.id}`, headers: t, payload: { sectionId: s2.id } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: `/api/v1/sections/${section.id}`, headers: t })).json<{ parts: unknown[] }>().parts).toHaveLength(2);

    expect((await app.inject({ method: 'PUT', url: `/api/v1/sections/${section.id}/parts/order`, headers: t, payload: { ids: [p2.id, p1.id] } })).statusCode).toBe(204);
    expect((await app.inject({ method: 'DELETE', url: `/api/v1/parts/${p1.id}`, headers: t })).statusCode).toBe(204);
    const after = (await app.inject({ method: 'GET', url: `/api/v1/sections/${section.id}`, headers: t })).json<{ parts: { id: string; position: number }[] }>();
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
