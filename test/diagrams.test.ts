import { describe, expect, it } from 'vitest';
import type { LlmRequest } from '../src/modules/ai/llm.js';
import { DIAGRAM_REGENERATE_SYSTEM_PROMPT } from '../src/modules/courses/section-generation-prompts.js';
import { inlineJobs } from '../src/shared/jobs.js';
import { createUser, db, fakeEmbedder, fakeProvider, login, makeApp, resetDbBeforeEach } from './helpers.js';
import { llmSettings } from '../src/db/schema.js';

resetDbBeforeEach();

const part = (type: string, extras: Record<string, unknown> = {}) => ({
  type,
  title: type,
  content: 'c',
  narration: 'n',
  question: null,
  options: null,
  correctOptionId: null,
  expectedAnswer: null,
  rubric: null,
  interactionRequired: false,
  hint: null,
  correctFeedback: null,
  incorrectFeedback: null,
  objectives: [],
  citations: [],
  visuals: [],
  ...extras,
});

const flow = {
  id: 'cycle',
  kind: 'flowchart',
  title: 'Water cycle',
  nodes: [
    { id: 'evap', label: 'Evaporation', description: '' },
    { id: 'rain', label: 'Rain', description: '' },
  ],
  edges: [{ id: 'e1', from: 'evap', to: 'rain', label: '' }],
  series: [],
  citedExcerpts: [],
};

async function setup(plan: object, reply?: (req: LlmRequest) => string) {
  const provider = fakeProvider('gemini-flash', {
    reply: (req) => (reply ? reply(req) : JSON.stringify(plan)),
  });
  const queue = inlineJobs();
  const app = await makeApp({}, [provider, fakeProvider('gpt-sol', { ready: false })], queue, fakeEmbedder());
  await db.insert(llmSettings).values({ id: 1, activeModelKey: 'gemini-flash' });
  await createUser('teacher', 'teacher1');
  await createUser('teacher', 'teacher2');
  const t = await login(app, 'teacher1');
  const course = (await app.inject({ method: 'POST', url: '/api/v1/courses', headers: t, payload: { title: 'Science', language: 'en', audience: { targetAudience: 'Grade 6 students' } } })).json<{ id: string }>();
  return { app, provider, queue, t, course };
}

type Detail = {
  diagrams: typeof flow[];
  draft: { diagrams: typeof flow[]; parts: { diagramFocus: { diagramId: string; nodes: string[] } | null }[] } | null;
  parts: { diagramFocus: { diagramId: string; nodes: string[] } | null }[];
};

describe('section diagrams', () => {
  it('stores a generated diagram once and lets two parts share it', async () => {
    const plan = {
      title: 'Water',
      summary: 's',
      objectives: ['o'],
      durationMinutes: 20,
      suggestedAssessments: [],
      diagrams: [flow],
      parts: [
        part('introduction', { diagramFocus: { diagramId: 'cycle', nodes: ['evap'], edges: ['e1'], cues: [{ at: 0, nodes: ['evap'], edges: [] }] } }),
        part('concept', { diagramFocus: { diagramId: 'cycle', nodes: ['rain'], edges: ['e1'], cues: [] } }),
        part('summary'),
      ],
    };
    const { app, queue, t, course } = await setup(plan);
    const section = (await app.inject({ method: 'POST', url: `/api/v1/courses/${course.id}/sections`, headers: t, payload: { targetAudience: 'Grade 6', description: 'Teach the water cycle in everyday terms for the class.' } })).json<{ id: string }>();
    await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/generate`, headers: t });
    await queue.idle();

    const review = (await app.inject({ url: `/api/v1/sections/${section.id}`, headers: t })).json<Detail>();
    expect(review.draft?.diagrams.map((d) => d.id)).toEqual(['cycle']);
    expect(review.draft?.parts.map((p) => p.diagramFocus?.diagramId ?? null)).toEqual(['cycle', 'cycle', null]);
    expect(review.draft?.parts[0]?.diagramFocus?.nodes).toEqual(['evap']);

    const saved = (await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/draft/accept`, headers: t })).json<Detail>();
    expect(saved.diagrams.map((d) => d.id)).toEqual(['cycle']);
    expect(saved.parts.map((p) => p.diagramFocus?.diagramId ?? null)).toEqual(['cycle', 'cycle', null]);
  });

  it('drops a generated chart that invents numbers without citations', async () => {
    const plan = {
      title: 'Stats',
      summary: 's',
      objectives: ['o'],
      durationMinutes: 20,
      suggestedAssessments: [],
      diagrams: [
        {
          id: 'scores',
          kind: 'chart',
          title: 'Scores',
          nodes: [],
          edges: [],
          series: [{ name: 'Test', points: [{ label: 'A', value: 99 }] }],
          citedExcerpts: [],
        },
      ],
      parts: [part('introduction'), part('concept'), part('summary')],
    };
    const { app, queue, t, course } = await setup(plan);
    const section = (await app.inject({ method: 'POST', url: `/api/v1/courses/${course.id}/sections`, headers: t, payload: { description: 'Teach reading a simple table of results without inventing numbers.' } })).json<{ id: string }>();
    await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/generate`, headers: t });
    await queue.idle();
    const review = (await app.inject({ url: `/api/v1/sections/${section.id}`, headers: t })).json<Detail>();
    expect(review.draft?.diagrams).toEqual([]);
  });

  it('lets the owner edit and delete a diagram, and 404s another teacher', async () => {
    const plan = {
      title: 'Water',
      summary: 's',
      objectives: ['o'],
      durationMinutes: 20,
      suggestedAssessments: [],
      diagrams: [flow],
      parts: [part('introduction', { diagramFocus: { diagramId: 'cycle', nodes: ['evap', 'rain'], edges: [], cues: [] } }), part('concept'), part('summary')],
    };
    const { app, queue, t, course } = await setup(plan);
    const section = (await app.inject({ method: 'POST', url: `/api/v1/courses/${course.id}/sections`, headers: t, payload: { description: 'Teach the water cycle in everyday terms for the class.' } })).json<{ id: string }>();
    await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/generate`, headers: t });
    await queue.idle();
    await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/draft/accept`, headers: t });

    const patched = (
      await app.inject({
        method: 'PATCH',
        url: `/api/v1/sections/${section.id}/diagrams/cycle`,
        headers: t,
        payload: { ...flow, title: 'The water cycle' },
      })
    ).json<Detail>();
    expect(patched.diagrams[0]?.title).toBe('The water cycle');

    const t2 = await login(app, 'teacher2');
    expect((await app.inject({ method: 'PATCH', url: `/api/v1/sections/${section.id}/diagrams/cycle`, headers: t2, payload: { ...flow, title: 'Stolen' } })).statusCode).toBe(404);

    const gone = (await app.inject({ method: 'DELETE', url: `/api/v1/sections/${section.id}/diagrams/cycle`, headers: t })).json<Detail>();
    expect(gone.diagrams).toEqual([]);
    expect(gone.parts[0]?.diagramFocus).toBeNull();
  });

  it('regenerates a diagram with the same id', async () => {
    const plan = {
      title: 'Water',
      summary: 's',
      objectives: ['o'],
      durationMinutes: 20,
      suggestedAssessments: [],
      diagrams: [flow],
      parts: [part('introduction', { diagramFocus: { diagramId: 'cycle', nodes: ['evap', 'rain'], edges: [], cues: [] } }), part('concept'), part('summary')],
    };
    const { app, queue, t, course } = await setup(plan, (req) => {
      if (req.system === DIAGRAM_REGENERATE_SYSTEM_PROMPT) {
        return JSON.stringify({ ...flow, title: 'Redrawn cycle' });
      }
      return JSON.stringify(plan);
    });
    const section = (await app.inject({ method: 'POST', url: `/api/v1/courses/${course.id}/sections`, headers: t, payload: { description: 'Teach the water cycle in everyday terms for the class.' } })).json<{ id: string }>();
    await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/generate`, headers: t });
    await queue.idle();
    await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/draft/accept`, headers: t });
    const next = (await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/diagrams/cycle/regenerate`, headers: t })).json<Detail>();
    expect(next.diagrams[0]).toMatchObject({ id: 'cycle', title: 'Redrawn cycle' });
  });

  it('keeps the teacher flowchart and drops a generated duplicate of the same kind', async () => {
    const plan = {
      title: 'Water',
      summary: 's',
      objectives: ['o'],
      durationMinutes: 20,
      suggestedAssessments: [],
      diagrams: [flow],
      parts: [
        part('introduction', { diagramFocus: { diagramId: 'flow', nodes: ['evaporation'], edges: [], cues: [{ at: 0, nodes: ['evaporation'], edges: [] }] } }),
        part('concept', { diagramFocus: { diagramId: 'flow', nodes: ['rain'], edges: [], cues: [] } }),
        part('summary'),
      ],
    };
    const { app, queue, t, course } = await setup(plan);
    const section = (
      await app.inject({
        method: 'POST',
        url: `/api/v1/courses/${course.id}/sections`,
        headers: t,
        payload: {
          description: 'Teach the water cycle in everyday terms for the class.',
          teacherFlow: `Evaporation: water turns into vapor
Rain: vapor falls as rain
Evaporation -> Rain: cools`,
          teacherStory: 'Follow a drop of water from the sea to the cloud and back.',
        },
      })
    ).json<{ id: string }>();
    await app.inject({ method: 'POST', url: `/api/v1/sections/${section.id}/generate`, headers: t });
    await queue.idle();
    const review = (await app.inject({ url: `/api/v1/sections/${section.id}`, headers: t })).json<Detail>();
    expect(review.draft?.diagrams.map((d) => d.id)).toEqual(['flow']);
    expect(review.draft?.parts.map((p) => p.diagramFocus?.diagramId ?? null)).toEqual(['flow', 'flow', null]);
    expect(review.draft?.parts[0]?.diagramFocus?.nodes).toEqual(['evaporation']);
  });
});
