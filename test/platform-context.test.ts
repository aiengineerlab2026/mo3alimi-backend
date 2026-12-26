import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { courseMembers, courses, courseStaff, llmSettings, organizationTeachers, users } from '../src/db/schema.js';
import type { LlmRequest } from '../src/modules/ai/llm.js';
import { must } from '../src/shared/http/errors.js';
import { createUser, db, fakeProvider, login, makeApp, resetDbBeforeEach } from './helpers.js';

resetDbBeforeEach();

const idOf = async (username: string) => must((await db.select({ id: users.id }).from(users).where(eq(users.username, username)))[0]).id;
const course = async (ownerId: string, title: string, published: boolean, visibility: 'public' | 'private' = 'public') =>
  must((await db.insert(courses).values({ ownerId, title, language: 'en', visibility, status: published ? 'published' : 'draft' }).returning({ id: courses.id }))[0]).id;

describe('assistant platform context', () => {
  it('tells each role about published courses and its own organization links, never another organization’s or learners’ names', async () => {
    const gemini = fakeProvider('gemini-flash');
    const app = await makeApp({}, [gemini, fakeProvider('gpt-sol', { ready: false })]);
    await db.insert(llmSettings).values({ id: 1, activeModelKey: 'gemini-flash' });
    for (const [role, u, name] of [
      ['admin', 'adm', 'Admin'],
      ['organization', 'sca', 'Cedar Organization'],
      ['organization', 'scb', 'Birch Organization'],
      ['teacher', 'tea', 'Rana Teacher'],
      ['teacher', 'teb', 'Omar Teacher'],
      ['student', 'stu', 'Lina Haddad'],
    ] as const)
      await createUser(role, u, { displayName: name });
    const [adm, sca, scb, tea, teb, stu] = [await idOf('adm'), await idOf('sca'), await idOf('scb'), await idOf('tea'), await idOf('teb'), await idOf('stu')];
    await db.insert(organizationTeachers).values([
      { organizationId: sca, teacherId: tea, status: 'active' },
      { organizationId: scb, teacherId: teb, status: 'active' },
    ]);
    const organizationCourse = await course(sca, 'Cedar algebra', false);
    await db.insert(courseStaff).values({ courseId: organizationCourse, userId: tea, role: 'editor' });
    await course(adm, 'Library geometry', true, 'private');
    const open = await course(teb, 'Open biology', true);
    await course(teb, 'Draft history', false);
    await db.insert(courseMembers).values({ courseId: open, userId: stu });

    const ask = async (username: string) => {
      const h = await login(app, username);
      const c = (await app.inject({ method: 'POST', url: '/api/v1/conversations', headers: h })).json<{ id: string }>();
      await app.inject({ method: 'POST', url: `/api/v1/conversations/${c.id}/messages`, headers: h, payload: { content: 'What is on the platform?' } });
      const req = gemini.calls.at(-1) as LlmRequest;
      return req.messages.map((m) => m.content).join('\n');
    };

    const organization = await ask('sca');
    expect(organization).toContain('<platform>');
    expect(organization).toContain('Cedar Organization');
    expect(organization).toContain('Rana Teacher: Cedar algebra (editor)');
    expect(organization).toContain('Library geometry (en) by Admin (platform admin)'); // the admin library, even while private
    expect(organization).toContain('Open biology (en) by Omar Teacher (teacher)'); // named as a publisher only
    expect(organization).not.toContain('  - Omar Teacher'); // not one of this organization's teachers
    expect(organization).not.toContain('Birch Organization');
    expect(organization).not.toContain('Draft history');

    const teacher = await ask('tea');
    expect(teacher).toContain('Open biology');
    expect(teacher).toContain('Omar Teacher (teacher)'); // named as a publisher
    expect(teacher).toContain('Cedar Organization');
    expect(teacher).not.toContain('Library geometry'); // admin courses are for organizations only
    expect(teacher).not.toContain('Birch Organization');

    const student = await ask('stu');
    expect(student).toContain('Your courses and progress');
    expect(student).toContain('Open biology by Omar Teacher (teacher): progress 0% (0 of 0 parts done); not started');
    expect(student).not.toContain('Cedar Organization');

    const admin = await ask('adm');
    expect(admin).toContain('Cedar Organization: 1 teacher(s)');
    expect(admin).toContain('Birch Organization: 1 teacher(s)');

    // Learners are never named to the model, in any role's context.
    for (const blob of [organization, teacher, admin]) expect(blob).not.toContain('Lina Haddad');
    await app.close();
  });
});
