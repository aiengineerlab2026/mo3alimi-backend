import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { courseDocuments, llmSettings } from '../src/db/schema.js';
import type { LlmRequest } from '../src/modules/ai/llm.js';
import { inlineJobs } from '../src/shared/jobs.js';
import { makeDocx, makePdf } from './fixtures.js';
import { createUser, db, fakeEmbedder, fakeProvider, login, makeApp, resetDbBeforeEach, welcome } from './helpers.js';

resetDbBeforeEach();

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('diagram')]);
const part = (type: string, visuals: { excerpt: string; caption: string }[] = []) => welcome({
  type, title: type, content: 'c', narration: 'n', question: null, options: null, correctOptionId: null, expectedAnswer: null, rubric: null,
  interactionRequired: false, hint: null, correctFeedback: null, incorrectFeedback: null, objectives: [], citations: [], visuals,
});

async function setup(plan: object) {
  const provider = fakeProvider('gemini-flash', {
    reply: () => ((provider.calls.at(-1) as LlmRequest).messages[0]?.images ? JSON.stringify({ description: 'Force diagram', text: 'F = 10 N' }) : JSON.stringify(plan)),
  });
  const queue = inlineJobs();
  const app = await makeApp({}, [provider, fakeProvider('gpt-sol', { ready: false })], queue, fakeEmbedder());
  await db.insert(llmSettings).values({ id: 1, activeModelKey: 'gemini-flash' });
  await createUser('teacher', 'teacher1');
  await createUser('teacher', 'teacher2');
  const t = await login(app, 'teacher1');
  const course = (await app.inject({ method: 'POST', url: '/api/v1/courses', headers: t, payload: { title: 'Physics', language: 'en', audience: { targetAudience: 'Grade 10 students' } } })).json<{ id: string }>();
  const upload = async (name: string, body: Buffer, headers: Record<string, string> = t, courseId = course.id) => {
    const res = await app.inject({ method: 'POST', url: `/api/v1/courses/${courseId}/documents`, headers: { ...headers, 'content-type': 'application/octet-stream', 'x-file-name': name }, payload: body });
    await queue.idle();
    return res.json<{ id: string }>();
  };
  return { app, provider, queue, t, course, upload };
}

type Visual = { documentId: string; unit: number; kind: string; caption: string };
type Detail = { parts: { visuals: Visual[] }[]; draft: { parts: { title: string; visuals: Visual[] }[]; unusedVisuals: string[] } | null };

describe('part visuals', () => {
  it('offers only "shown" references as visuals, maps excerpt ids to pages, drops the rest and reports unused ones', async () => {
    // R1 = image (shown), R2/R3 = pdf pages 1-2 (shown), R4 = docx (not shown)
    const plan = {
      title: 'Forces', summary: 's', objectives: ['o'], durationMinutes: 20, suggestedAssessments: [],
      // At most one page per part: R4 is not shown and R99 was never offered.
      parts: [part('introduction', [{ excerpt: 'R1', caption: 'The force diagram' }]), part('concept', [{ excerpt: 'R3', caption: 'Page 2' }]), part('concept', [{ excerpt: 'R4', caption: 'not shown' }]), part('summary', [{ excerpt: 'R99', caption: 'unknown' }])],
    };
    const { app, provider, queue, t, course, upload } = await setup(plan);
    const img = await upload('diagram.png', PNG);
    const pdf = await upload('book.pdf', makePdf(['Page one', 'Page two']));
    const docx = await upload('notes.docx', makeDocx([{ text: 'Notes' }]));
    const extra = await upload('unused.png', Buffer.concat([PNG, Buffer.from('2')]));
    const lesson = (
      await app.inject({
        method: 'POST', url: `/api/v1/courses/${course.id}/lessons`, headers: t,
        payload: { targetAudience: 'Grade 9', references: [
          { documentId: img.id, fromUnit: 1, toUnit: 1, showDuringExplanation: true },
          { documentId: pdf.id, fromUnit: 1, toUnit: 2, showDuringExplanation: true },
          { documentId: docx.id, fromUnit: 1, toUnit: 1 },
          { documentId: extra.id, fromUnit: 1, toUnit: 1, showDuringExplanation: true },
        ] },
      })
    ).json<{ id: string }>();
    await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/generate`, headers: t });
    await queue.idle();

    const prompt = (provider.calls.at(-1) as LlmRequest).messages[0]?.content ?? '';
    expect(prompt.match(/visual="true"/g)).toHaveLength(4); // image, 2 pdf pages, extra image; never the docx
    expect(prompt).toMatch(/<excerpt id="R4" source="notes\.docx[^"]*">/);

    const detail = (await app.inject({ url: `/api/v1/lessons/${lesson.id}`, headers: t })).json<Detail>();
    expect(detail.draft?.parts.slice(0, 2).map((p) => p.visuals)).toEqual([
      // a still image links straight to the courses bucket; a PDF page is rendered by the units route
      [{ documentId: img.id, unit: 1, kind: 'png', caption: 'The force diagram', fileName: 'diagram.png', url: expect.stringMatching(new RegExp(`^https://blobs\\.test/[0-9a-f-]{36}/documents/${img.id}\\.png$`)) as string }],
      [{ documentId: pdf.id, unit: 2, kind: 'pdf', caption: 'Page 2', fileName: 'book.pdf', url: null }],
    ]);
    // parts with no uploaded visual get an AI picture
    for (const p of detail.draft?.parts.slice(2) ?? []) expect(p.visuals.map((v) => v.caption)).toEqual([p.title]);
    expect(detail.draft?.unusedVisuals).toEqual(['unused.png']);

    // accepted parts keep them; unchecking "show" hides them without regenerating
    const saved = (await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/draft/accept`, headers: t })).json<Detail>();
    expect(saved.parts[0]?.visuals).toHaveLength(1);
    await app.inject({ method: 'PUT', url: `/api/v1/lessons/${lesson.id}/references`, headers: t, payload: { references: [{ documentId: img.id, fromUnit: 1, toUnit: 1 }, { documentId: pdf.id, fromUnit: 1, toUnit: 2, showDuringExplanation: true }] } });
    const after = (await app.inject({ url: `/api/v1/lessons/${lesson.id}`, headers: t })).json<Detail>();
    expect(after.parts.map((p) => p.visuals.length)).toEqual([0, 1, 0, 0]);
  });

  it('drops forged visuals in teacher draft edits (other course, not shown, out of range) and keeps the ranked rest, shown one first', async () => {
    const plan = { title: 'F', summary: 's', objectives: ['o'], durationMinutes: 20, suggestedAssessments: [], parts: [part('introduction'), part('concept'), part('summary')] };
    const { app, queue, t, course, upload } = await setup(plan);
    const pdf = await upload('book.pdf', makePdf(['one', 'two', 'three']));
    const other = (await app.inject({ method: 'POST', url: '/api/v1/courses', headers: t, payload: { title: 'Other', language: 'en', audience: { targetAudience: 'Grade 10 students' } } })).json<{ id: string }>();
    const foreign = await upload('foreign.png', PNG, t, other.id);
    const lesson = (await app.inject({ method: 'POST', url: `/api/v1/courses/${course.id}/lessons`, headers: t, payload: { targetAudience: 'Grade 9', references: [{ documentId: pdf.id, fromUnit: 1, toUnit: 2, showDuringExplanation: true }] } })).json<{ id: string }>();
    await app.inject({ method: 'POST', url: `/api/v1/lessons/${lesson.id}/generate`, headers: t });
    await queue.idle();
    const draft = (await app.inject({ url: `/api/v1/lessons/${lesson.id}`, headers: t })).json<{ draft: { parts: Record<string, unknown>[] } & Record<string, unknown> }>().draft;
    const v = (documentId: string, unit: number, kind = 'pdf') => ({ documentId, unit, kind, caption: 'x' });
    const parts = draft.parts.map((p, i) => ({ ...p, visuals: i === 0 ? [v(pdf.id, 3), v(foreign.id, 1, 'png'), v(pdf.id, 2), v(pdf.id, 1)] : [] }));
    const res = (await app.inject({ method: 'PUT', url: `/api/v1/lessons/${lesson.id}/draft`, headers: t, payload: { ...draft, parts } })).json<Detail>();
    expect(res.draft?.parts[0]?.visuals).toEqual([{ ...v(pdf.id, 2), fileName: 'book.pdf', url: null }, { ...v(pdf.id, 1), fileName: 'book.pdf', url: null }]);
  });

  it('shows a PDF page as a PNG and any unit as text, only to the owner', async () => {
    const { app, t, upload } = await setup({});
    const pdf = await upload('book.pdf', makePdf(['First page', 'Second page']));
    const docx = await upload('notes.docx', makeDocx([{ text: 'Forces', heading: true }, { text: 'A push or pull.' }]));
    const view = await app.inject({ url: `/api/v1/documents/${pdf.id}/units/2`, headers: t });
    expect(view.json()).toMatchObject({ kind: 'pdf', text: 'Second page', image: true });
    const png = await app.inject({ url: `/api/v1/documents/${pdf.id}/units/2/image`, headers: t });
    expect(png.statusCode).toBe(200);
    expect(png.headers['content-type']).toBe('image/png');
    expect(png.rawPayload.subarray(1, 4).toString()).toBe('PNG');
    expect((await app.inject({ url: `/api/v1/documents/${pdf.id}/units/3`, headers: t })).statusCode).toBe(404);
    expect((await app.inject({ url: `/api/v1/documents/${docx.id}/units/1`, headers: t })).json()).toMatchObject({ kind: 'docx', label: 'Forces', image: false });
    expect((await app.inject({ url: `/api/v1/documents/${docx.id}/units/1/image`, headers: t })).statusCode).toBe(404);
    const t2 = await login(app, 'teacher2');
    expect((await app.inject({ url: `/api/v1/documents/${pdf.id}/units/1`, headers: t2 })).statusCode).toBe(404);
    expect((await app.inject({ url: `/api/v1/documents/${pdf.id}/units/1/image`, headers: t2 })).statusCode).toBe(404);
  });

  it('restores the page image of a PDF read before bytes were kept when the same file is uploaded again', async () => {
    const { app, t, upload } = await setup({});
    const file = makePdf(['Only page']);
    const pdf = await upload('old.pdf', file);
    const stored = async () => (await db.select({ content: courseDocuments.content, key: courseDocuments.storageKey }).from(courseDocuments).where(eq(courseDocuments.id, pdf.id)))[0];
    expect(await stored()).toEqual({ content: null, key: expect.stringMatching(new RegExp(`^[0-9a-f-]{36}/documents/${pdf.id}\\.pdf$`)) as string }); // in the courses bucket, not the database
    await db.update(courseDocuments).set({ content: null, storageKey: null }).where(eq(courseDocuments.id, pdf.id));
    expect((await app.inject({ url: `/api/v1/documents/${pdf.id}/units/1`, headers: t })).json()).toMatchObject({ image: false });
    const again = await upload('old.pdf', file);
    expect(again.id).toBe(pdf.id);
    expect((await app.inject({ url: `/api/v1/documents/${pdf.id}/units/1`, headers: t })).json()).toMatchObject({ image: true });
    expect((await app.inject({ url: `/api/v1/documents/${pdf.id}/units/1/image`, headers: t })).statusCode).toBe(200);
    expect((await stored())?.key).toMatch(new RegExp(`/documents/${pdf.id}\\.pdf$`));
  });
});
