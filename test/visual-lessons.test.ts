import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { courseDocuments, llmSettings } from '../src/db/schema.js';
import type { LlmRequest } from '../src/modules/ai/llm.js';
import { inlineJobs } from '../src/shared/jobs.js';
import { makePdf, makePptx } from './fixtures.js';
import { createUser, db, fakeEmbedder, fakeProvider, login, makeApp, resetDbBeforeEach, welcome } from './helpers.js';

resetDbBeforeEach();

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('slide-picture')]);
const part = (type: string, visuals: { excerpt: string; caption: string }[] = []) => welcome({
  type, title: type, content: 'c', narration: 'n', question: null, options: null, correctOptionId: null, expectedAnswer: null, rubric: null,
  interactionRequired: false, hint: null, correctFeedback: null, incorrectFeedback: null, objectives: [], citations: [], visuals,
});
// R1/R2 = pdf pages 1-2 (shown): part 1 fits both (page 1 first), part 2 none.
const plan = { title: 'Times', summary: 's', objectives: ['o'], durationMinutes: 20, suggestedAssessments: [], parts: [part('introduction', [{ excerpt: 'R1', caption: 'Groups' }, { excerpt: 'R2', caption: 'Number line' }]), part('concept'), part('summary')] };
const isPages = (r: LlmRequest) => r.system.includes('pages or slides a teacher will show');
const isRewrite = (r: LlmRequest) => r.system.includes('rewriting ONE part');

async function setup() {
  const provider = fakeProvider('gemini-flash', {
    reply: (r) => {
      if (isPages(r)) return JSON.stringify({ pages: [...String(r.messages[0]?.content).matchAll(/Page (\d+):/g)].map((m) => ({ number: Number(m[1]), shows: `Picture ${m[1]}: 3 groups of 4 apples` })) });
      if (isRewrite(r)) return JSON.stringify({ ...part('introduction'), title: 'Jumps', content: 'Look at the number line: four jumps of three reach twelve.', narration: 'Look at the number line.' });
      return JSON.stringify(plan);
    },
  });
  const queue = inlineJobs();
  const app = await makeApp({}, [provider, fakeProvider('gpt-sol', { ready: false })], queue, fakeEmbedder());
  await db.insert(llmSettings).values({ id: 1, activeModelKey: 'gemini-flash' });
  await createUser('teacher', 'teacher1');
  await createUser('teacher', 'teacher2');
  const t = await login(app, 'teacher1');
  const t2 = await login(app, 'teacher2');
  const course = (await app.inject({ method: 'POST', url: '/api/v1/courses', headers: t, payload: { title: 'Maths', language: 'en', audience: { targetAudience: 'Grade 3' } } })).json<{ id: string }>();
  const upload = async (name: string, body: Buffer) => {
    const res = await app.inject({ method: 'POST', url: `/api/v1/courses/${course.id}/documents`, headers: { ...t, 'content-type': 'application/octet-stream', 'x-file-name': name }, payload: body });
    await queue.idle();
    return res.json<{ id: string }>();
  };
  return { app, provider, queue, t, t2, course, upload };
}
type Visual = { documentId: string; unit: number; caption: string };
type Detail = { draft: { parts: { title: string; visuals: Visual[] }[] } | null };

describe('visual-driven lessons', () => {
  it('reads the pictures on PPTX slides at upload (slides keep no bytes) and caches them', async () => {
    const { provider, upload } = await setup();
    const doc = await upload('deck.pptx', makePptx(['Groups', 'No pictures here'], [[PNG]]));
    const [row] = await db.select({ notes: courseDocuments.visualNotes, content: courseDocuments.content }).from(courseDocuments).where(eq(courseDocuments.id, doc.id));
    expect(row?.notes).toEqual(['Picture 1: 3 groups of 4 apples', null]);
    expect(row?.content).toBeNull();
    const call = (provider.calls as LlmRequest[]).find(isPages);
    expect(call?.messages[0]?.images).toHaveLength(1);
    expect(call?.messages[0]?.content).toContain('Page 1: 1 picture(s); its text: Groups');
  });

  it('reads shown PDF pages once, writes parts around them, ranks visuals and lets the teacher switch', async () => {
    const { app, provider, queue, t, t2, course, upload } = await setup();
    const pdf = await upload('times.pdf', makePdf(['Groups of apples', 'A number line']));
    expect((provider.calls as LlmRequest[]).filter(isPages)).toHaveLength(0); // not read until a lesson shows it
    const lesson = (await app.inject({ method: 'POST', url: `/api/v1/courses/${course.id}/lessons`, headers: t, payload: { targetAudience: '', references: [{ documentId: pdf.id, fromUnit: 1, toUnit: 2, showDuringExplanation: true }] } })).json<{ id: string }>();
    const generate = async () => {
      await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/generate`, headers: { ...t, 'idempotency-key': `g-${Math.random()}` } });
      await queue.idle();
    };
    await generate();
    const pages = (provider.calls as LlmRequest[]).filter(isPages);
    expect(pages).toHaveLength(1); // both pages in one call
    expect(pages[0]?.messages[0]?.images?.every((i) => i.mimeType === 'image/png')).toBe(true);
    const prompt = String((provider.calls as LlmRequest[]).findLast((r) => !isPages(r))?.messages[0]?.content);
    expect(prompt).toContain('[On screen: Picture 2: 3 groups of 4 apples]');

    let detail = (await app.inject({ url: `/api/v1/lessons/${lesson.id}`, headers: t })).json<Detail>();
    expect(detail.draft?.parts[0]?.visuals.map((v) => v.unit)).toEqual([1, 2]);
    expect(detail.draft?.parts[1]?.visuals.map((v) => v.caption)).toEqual([detail.draft?.parts[1]?.title]); // AI picture, no upload

    // Cached: generating again reads no page.
    await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/draft/discard`, headers: t });
    await generate();
    expect((provider.calls as LlmRequest[]).filter(isPages)).toHaveLength(1);

    const pick = (who: Record<string, string>, unit: number, index = 0) => app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/parts/${index}/visual`, headers: who, payload: { documentId: pdf.id, unit } });
    expect((await pick(t2, 2)).statusCode).toBe(404);
    expect((await pick(t, 2, 1)).statusCode).toBe(422); // not offered for that part
    const res = await pick(t, 2);
    expect(res.statusCode).toBe(200);
    detail = res.json<Detail>();
    expect(detail.draft?.parts[0]).toMatchObject({ title: 'Jumps', visuals: [{ unit: 2 }, { unit: 1 }] });
    const rewrite = String((provider.calls as LlmRequest[]).findLast(isRewrite)?.messages[0]?.content);
    expect(rewrite).toMatch(/<material file="times\.pdf" unit="2">\nA number line\n\[On screen: Picture 2/);

    // Learners see only the chosen visual.
    await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/draft/accept`, headers: t });
    const v = (await app.inject({ method: 'POST', url: '/api/v1/learning-sessions', headers: t, payload: { lessonId: lesson.id, source: 'saved' } })).json<{ part: { visuals: Visual[] } }>();
    expect(v.part.visuals.map((x) => x.unit)).toEqual([2]);
  });
});
