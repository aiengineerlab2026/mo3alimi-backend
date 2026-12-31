import { describe, expect, it } from 'vitest';
import { llmSettings } from '../src/db/schema.js';
import type { LlmEvent, LlmProvider, LlmRequest } from '../src/modules/ai/llm.js';
import { BREVITY } from '../src/modules/chat/chat.routes.js';
import { createUser, db, fakeProvider, login, makeApp, resetDbBeforeEach } from './helpers.js';

resetDbBeforeEach();

/** The main chat's model: proposes one tool call; every other request (titles, generation) goes to the usual fake. */
async function setup() {
  const base = fakeProvider('gemini-flash');
  let call: { name: string; args: unknown } | null = null;
  const chatCalls: LlmRequest[] = [];
  const provider: LlmProvider = {
    ...base,
    async *stream(req): AsyncIterable<LlmEvent> {
      if (!req.system.includes(BREVITY)) {
        yield* base.stream(req);
        return;
      }
      chatCalls.push(req);
      if (call && req.tools?.length) yield { type: 'tool_call', ...call };
      else yield { type: 'text', text: 'Which course?' };
      yield { type: 'done', usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
  const app = await makeApp({}, [provider, fakeProvider('gpt-sol', { ready: false })]);
  await db.insert(llmSettings).values({ id: 1, activeModelKey: 'gemini-flash' });
  await createUser('teacher', 'nour');
  await createUser('teacher', 'other');
  await createUser('student', 'sara');
  const [teacher, other, student] = await Promise.all([login(app, 'nour'), login(app, 'other'), login(app, 'sara')]);
  const chat = async (headers: Record<string, string>, content: string, attachments = 0) => {
    const id = (await app.inject({ method: 'POST', url: '/api/v1/conversations', headers })).json<{ id: string }>().id;
    const res = await app.inject({ method: 'POST', url: `/api/v1/conversations/${id}/messages`, headers, payload: { content, attachments } });
    const saved = (await app.inject({ url: `/api/v1/conversations/${id}/messages`, headers })).json<{ items: { role: string; content: string; created: unknown }[] }>().items.at(-1);
    return { sse: res.body, saved };
  };
  const listCourses = async (headers: Record<string, string>) => (await app.inject({ url: '/api/v1/courses', headers })).json<{ items: { id: string; title: string }[] }>().items;
  return { app, teacher, other, student, chat, listCourses, chatCalls, propose: (name: string, args: unknown) => (call = { name, args }) };
}

describe('main chat tools', () => {
  it('creates a course as the signed-in teacher once the required attributes are given', async () => {
    const { teacher, other, chat, listCourses, propose } = await setup();
    propose('create_course', { title: 'Multiplication', language: 'en', targetAudience: 'Grade 3 pupils' });
    const { sse, saved } = await chat(teacher, 'Create a course called Multiplication for grade 3 pupils, in English');
    const mine = await listCourses(teacher);
    expect(mine.map((c) => c.title)).toEqual(['Multiplication']);
    expect(sse).toContain('event: created');
    expect(saved).toMatchObject({ role: 'assistant', created: { kind: 'course', courseId: mine[0]?.id, lessonId: null, title: 'Multiplication' } });
    expect(await listCourses(other)).toEqual([]);
  });

  it('asks for a missing required attribute instead of creating', async () => {
    const { teacher, chat, listCourses, propose } = await setup();
    propose('create_course', { title: 'Multiplication', language: 'en', targetAudience: '' });
    const { saved } = await chat(teacher, 'create course for me called Multiplication');
    expect(saved?.content).toContain('who the course is for');
    expect(saved?.created).toBeNull();
    expect(await listCourses(teacher)).toEqual([]);
  });

  it("adds a lesson only to the caller's own course, found by title", async () => {
    const { app, teacher, other, chat, propose } = await setup();
    const mk = (h: Record<string, string>, title: string) => app.inject({ method: 'POST', url: '/api/v1/courses', headers: h, payload: { title, language: 'en', audience: { targetAudience: 'Grade 3' } } }).then((r) => r.json<{ id: string }>());
    const theirs = await mk(other, 'Secret maths');
    const mine = await mk(teacher, 'Multiplication');
    propose('create_lesson', { course: 'Secret maths', description: 'Times tables from 1 to 5 with arrays' });
    const blocked = await chat(teacher, 'Add a lesson on times tables to Secret maths');
    expect(blocked.saved?.created).toBeNull();
    expect(blocked.saved?.content).toContain('Course not found');
    expect((await app.inject({ url: `/api/v1/courses/${theirs.id}`, headers: other })).json<{ lessons: unknown[] }>().lessons).toEqual([]);

    propose('create_lesson', { course: 'multiplication', description: 'Times tables from 1 to 5 with arrays' });
    const ok = await chat(teacher, 'Add a lesson on times tables 1 to 5 to Multiplication');
    expect(ok.saved?.created).toMatchObject({ kind: 'lesson', courseId: mine.id });
    const lessons = (await app.inject({ url: `/api/v1/courses/${mine.id}`, headers: teacher })).json<{ lessons: { id: string }[] }>().lessons;
    expect(lessons).toHaveLength(1);
    // Generation was started: wait for the background job so it doesn't outlive the test.
    for (let i = 0; i < 50; i++) {
      const s = (await app.inject({ url: `/api/v1/lessons/${lessons[0]?.id}`, headers: teacher })).json<{ lesson: { status: string } }>().lesson.status;
      if (s !== 'generating' && s !== 'draft') break;
      await new Promise((r) => setTimeout(r, 100));
    }
  });

  it('with attached files, creates the lesson without generating it so the files can be added first', async () => {
    const { app, teacher, chat, propose } = await setup();
    const mine = (await app.inject({ method: 'POST', url: '/api/v1/courses', headers: teacher, payload: { title: 'Multiplication', language: 'en', audience: { targetAudience: 'Grade 3' } } })).json<{ id: string }>();
    propose('create_lesson', { course: 'Multiplication', description: 'Times tables from 1 to 5 with arrays', files: 'slides' });
    const { saved } = await chat(teacher, 'Add a lesson on times tables, use my slides\nAttached: tables.pptx', 1);
    expect(saved?.created).toMatchObject({ kind: 'lesson', courseId: mine.id, files: 'slides' });
    const lessons = (await app.inject({ url: `/api/v1/courses/${mine.id}`, headers: teacher })).json<{ lessons: { status: string }[] }>().lessons;
    expect(lessons.map((l) => l.status)).toEqual(['draft']);
  });

  it('gives students no tools, so a proposed call does nothing', async () => {
    const { student, chat, chatCalls, propose } = await setup();
    propose('create_course', { title: 'Hack', language: 'en', targetAudience: 'Everyone here' });
    const { saved } = await chat(student, 'create a course called Hack');
    expect(chatCalls.at(-1)?.tools).toBeUndefined();
    expect(saved?.created).toBeNull();
  });
});
