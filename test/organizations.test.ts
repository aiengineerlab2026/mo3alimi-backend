import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { auditLogs, courseMembers, llmSettings, users } from '../src/db/schema.js';
import { inlineJobs } from '../src/shared/jobs.js';
import { createUser, db, fakeEmbedder, fakeProvider, login, makeApp, resetDbBeforeEach, welcome } from './helpers.js';

resetDbBeforeEach();

const part = (type: string, title: string) => welcome({
  type, title, content: `${title} content`, narration: `${title} narration`, question: null, options: null, correctOptionId: null, expectedAnswer: null,
  rubric: null, interactionRequired: false, hint: null, correctFeedback: null, incorrectFeedback: null, objectives: [], citations: [], visuals: [],
});
const plan = { title: 'Inertia lesson', summary: 'summary', objectives: ['Explain inertia'], durationMinutes: 10, parts: [part('introduction', 'Intro'), part('summary', 'Recap')] };

type H = Record<string, string>;

async function setup() {
  const provider = fakeProvider('gemini-flash', { reply: () => JSON.stringify(plan) });
  const queue = inlineJobs();
  const app = await makeApp({}, [provider, fakeProvider('gpt-sol', { ready: false })], queue, fakeEmbedder());
  await db.insert(llmSettings).values({ id: 1, activeModelKey: 'gemini-flash' });
  await createUser('admin', 'admin1');
  await createUser('organization', 'organization1', { displayName: 'North Organization' });
  await createUser('organization', 'organization2');
  await createUser('teacher', 'teacher1', { email: 'nour@organization.test' });
  await createUser('teacher', 'teacher2');
  await createUser('student', 'student1');
  const id = async (u: string) => (await db.select({ id: users.id }).from(users).where(eq(users.username, u)))[0]?.id ?? '';
  const ids = { t1: await id('teacher1'), t2: await id('teacher2'), s1: await id('student1') };
  const h = { admin: await login(app, 'admin1'), sc: await login(app, 'organization1'), sc2: await login(app, 'organization2'), t1: await login(app, 'teacher1'), t2: await login(app, 'teacher2'), s1: await login(app, 'student1') };
  const req = (who: H, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) => app.inject({ method, url: `/api/v1${url}`, headers: who, ...(payload ? { payload } : {}) });
  /** An organization course with one saved lesson and student1 as a learner. */
  const course = async () => {
    const c = (await req(h.sc, 'POST', '/courses', { title: 'Physics', language: 'en', audience: { targetAudience: 'Grade 10' } })).json<{ id: string }>();
    const s = (await req(h.sc, 'POST', `/courses/${c.id}/lessons`, { targetAudience: '', description: 'Teach inertia with a bus.' })).json<{ id: string }>();
    await req(h.sc, 'POST', `/lessons/${s.id}/generate`);
    await queue.idle();
    await req(h.sc, 'POST', `/lessons/${s.id}/draft/accept`);
    await db.insert(courseMembers).values({ courseId: c.id, userId: ids.s1 });
    return { id: c.id, lessonId: s.id };
  };
  const linkActive = async () => {
    await req(h.sc, 'POST', '/organization/teachers/link', { identifier: 'nour@organization.test' });
    const organizationId = (await req(h.t1, 'GET', '/me/organizations')).json<{ items: { id: string }[] }>().items[0]?.id ?? '';
    await req(h.t1, 'POST', `/me/organizations/${organizationId}/accept`);
    return organizationId;
  };
  return { app, h, ids, req, course, linkActive };
}

describe('organization teachers', () => {
  it('counts the organization\'s own courses and learners only', async () => {
    const { h, req, course } = await setup();
    expect((await req(h.t1, 'GET', '/organization/overview')).statusCode).toBe(403);
    await course();
    await req(h.sc2, 'POST', '/courses', { title: 'Other', language: 'en', audience: { targetAudience: 'Grade 9' } });
    expect((await req(h.sc, 'GET', '/organization/overview')).json()).toEqual({ courses: 1, published: 0, students: 1 });
    expect((await req(h.sc2, 'GET', '/organization/overview')).json()).toEqual({ courses: 1, published: 0, students: 0 });
  });

  it('lets the organization cancel a pending invitation', async () => {
    const { h, ids, req } = await setup();
    await req(h.sc, 'POST', '/organization/teachers/link', { identifier: 'teacher1' });
    const organizationId = (await req(h.t1, 'GET', '/me/organizations')).json<{ items: { id: string }[] }>().items[0]?.id ?? '';
    expect((await req(h.t1, 'GET', '/me/notifications')).body).toContain('organization_invite');
    expect((await req(h.sc2, 'DELETE', `/organization/teachers/${ids.t1}`)).statusCode).toBe(404);
    expect((await req(h.sc, 'DELETE', `/organization/teachers/${ids.t1}`)).json<{ teachers: unknown[] }>().teachers).toEqual([]);
    expect((await req(h.t1, 'GET', '/me/notifications')).body).not.toContain('organization_invite');
    expect((await req(h.t1, 'POST', `/me/organizations/${organizationId}/accept`)).statusCode).toBe(404);
    const [row] = await db.select().from(auditLogs).where(eq(auditLogs.action, 'organization.invite_cancelled'));
    expect(row?.targetId).toBe(ids.t1);
  });

  it('lists teacher accounts the organization can invite, without emails', async () => {
    const { h, ids, req } = await setup();
    expect((await req(h.t1, 'GET', '/organization/teachers/directory')).statusCode).toBe(403);
    type Dir = { items: { id: string; username: string }[] };
    const all = await req(h.sc, 'GET', '/organization/teachers/directory');
    expect(all.json<Dir>().items.map((i) => i.username).sort()).toEqual(['teacher1', 'teacher2']);
    expect(all.body).not.toContain('nour@organization.test');
    expect((await req(h.sc, 'GET', '/organization/teachers/directory?q=her2')).json<Dir>().items.map((i) => i.id)).toEqual([ids.t2]);
    expect((await req(h.sc, 'GET', '/organization/teachers/directory?q=%25')).json<Dir>().items).toEqual([]);
    await req(h.sc, 'POST', '/organization/teachers/link', { identifier: 'teacher2' });
    expect((await req(h.sc, 'GET', '/organization/teachers/directory')).json<Dir>().items.map((i) => i.id)).toEqual([ids.t1]);
    // Another organization still sees teacher2.
    expect((await req(h.sc2, 'GET', '/organization/teachers/directory')).json<Dir>().items).toHaveLength(2);
  });

  it('links an existing teacher only after they accept', async () => {
    const { h, ids, req, course } = await setup();
    expect((await req(h.t1, 'GET', '/organization/teachers')).statusCode).toBe(403);
    expect((await req(h.sc, 'POST', '/organization/teachers/link', { identifier: 'nobody@organization.test' })).json<{ error: { code: string } }>().error.code).toBe('TEACHER_NOT_FOUND');
    expect((await req(h.sc, 'POST', '/organization/teachers/link', { identifier: 'student1' })).statusCode).toBe(404);

    const linked = await req(h.sc, 'POST', '/organization/teachers/link', { identifier: 'NOUR@organization.test' });
    expect(linked.json<{ teachers: unknown[] }>().teachers).toMatchObject([{ id: ids.t1, status: 'pending' }]);
    expect((await req(h.sc, 'POST', '/organization/teachers/link', { identifier: 'teacher1' })).json<{ error: { code: string } }>().error.code).toBe('ALREADY_LINKED');
    expect((await req(h.t1, 'GET', '/me/notifications')).json<{ items: { kind: string; text: string }[] }>().items[0]).toMatchObject({ kind: 'organization_invite', text: 'North Organization' });

    // Pending teachers can't be assigned.
    const c = await course();
    expect((await req(h.sc, 'PUT', `/courses/${c.id}/staff/${ids.t1}`, { role: 'teacher' })).json<{ error: { code: string } }>().error.code).toBe('NOT_LINKED');
    const organizations = (await req(h.t1, 'GET', '/me/organizations')).json<{ items: { id: string; status: string }[] }>();
    expect(organizations.items).toMatchObject([{ status: 'pending' }]);
    // Only the invited teacher can accept.
    expect((await req(h.t2, 'POST', `/me/organizations/${organizations.items[0]?.id ?? ''}/accept`)).statusCode).toBe(404);
    expect((await req(h.t1, 'POST', `/me/organizations/${organizations.items[0]?.id ?? ''}/accept`)).json<{ items: { status: string }[] }>().items[0]?.status).toBe('active');
    expect((await req(h.sc, 'PUT', `/courses/${c.id}/staff/${ids.t1}`, { role: 'teacher' })).statusCode).toBe(200);
  });

  it('creates a linked teacher account with a one-time temporary password', async () => {
    const { app, h, req } = await setup();
    const res = await req(h.sc, 'POST', '/organization/teachers', { username: 'Rana.T', email: 'rana@organization.test', displayName: 'Rana' });
    expect(res.statusCode).toBe(201);
    const body = res.json<{ temporaryPassword: string; teachers: { username: string; status: string }[] }>();
    expect(body.teachers).toMatchObject([{ username: 'rana.t', status: 'active' }]);
    const signIn = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { username: 'rana@organization.test', password: body.temporaryPassword } });
    expect(signIn.json<{ user: { role: string; mustChangePassword: boolean } }>().user).toMatchObject({ role: 'teacher', mustChangePassword: true });
    expect((await req(h.sc, 'POST', '/organization/teachers', { username: 'rana.t', email: 'other@organization.test', displayName: 'X' })).json<{ error: { code: string } }>().error.code).toBe('ACCOUNT_EXISTS');
    expect((await req(h.sc, 'POST', '/organization/teachers', { username: 'x', email: 'bad', displayName: 'X' })).statusCode).toBe(400);
  });
});

describe('course assignments', () => {
  it('lets an assigned teacher teach, an editor also edit, and nobody else in', async () => {
    const { h, ids, req, course, linkActive } = await setup();
    const c = await course();
    await linkActive();
    // Only the owning organization manages staff.
    expect((await req(h.sc2, 'PUT', `/courses/${c.id}/staff/${ids.t1}`, { role: 'editor' })).statusCode).toBe(404);
    expect((await req(h.t1, 'GET', `/courses/${c.id}/staff`)).statusCode).toBe(403);
    expect((await req(h.t1, 'GET', `/courses/${c.id}`)).statusCode).toBe(404);

    const staff = await req(h.sc, 'PUT', `/courses/${c.id}/staff/${ids.t1}`, { role: 'teacher' });
    expect(staff.json<{ staff: unknown[]; available: unknown[] }>()).toMatchObject({ staff: [{ userId: ids.t1, role: 'teacher' }], available: [] });
    expect((await req(h.t1, 'GET', '/me/notifications')).json<{ items: { kind: string }[] }>().items.some((n) => n.kind === 'course_assigned')).toBe(true);

    // Teacher: sees and teaches it, can't change it.
    expect((await req(h.t1, 'GET', '/courses')).json<{ items: { id: string; access: string }[] }>().items).toMatchObject([{ id: c.id, access: 'teacher' }]);
    expect((await req(h.t1, 'GET', `/courses/${c.id}`)).json<{ course: { access: string } }>().course.access).toBe('teacher');
    expect((await req(h.t1, 'GET', `/lessons/${c.lessonId}`)).json<{ canEdit: boolean }>().canEdit).toBe(false);
    expect((await req(h.t1, 'PATCH', `/courses/${c.id}`, { title: 'Hijacked' })).statusCode).toBe(404);
    expect((await req(h.t1, 'POST', `/courses/${c.id}/lessons`, { targetAudience: '', description: 'More inertia please.' })).statusCode).toBe(404);
    expect((await req(h.t1, 'DELETE', `/courses/${c.id}`)).statusCode).toBe(404);
    expect((await req(h.t1, 'GET', `/courses/${c.id}/members`)).json<{ members: { userId: string }[] }>().members).toMatchObject([{ userId: ids.s1 }]);
    expect((await req(h.t1, 'GET', '/exercises/recipients')).json<{ courses: { courseId: string }[] }>().courses.map((x) => x.courseId)).toEqual([c.id]);
    expect((await req(h.t1, 'POST', '/messages/threads', { userId: ids.s1 })).statusCode).toBe(200);
    expect((await req(h.s1, 'GET', '/messages/contacts')).json<{ teachers: { id: string }[] }>().teachers.map((x) => x.id)).toContain(ids.t1);
    // An unassigned teacher sees nothing.
    expect((await req(h.t2, 'GET', `/courses/${c.id}`)).statusCode).toBe(404);
    expect((await req(h.t2, 'GET', `/lessons/${c.lessonId}`)).statusCode).toBe(404);

    // Editor ("admin privilege"): edits settings and content, but can't delete the course or manage staff.
    await req(h.sc, 'PUT', `/courses/${c.id}/staff/${ids.t1}`, { role: 'editor' });
    expect((await req(h.t1, 'PATCH', `/courses/${c.id}`, { title: 'Physics 2' })).json<{ title: string }>().title).toBe('Physics 2');
    expect((await req(h.t1, 'GET', `/lessons/${c.lessonId}`)).json<{ canEdit: boolean }>().canEdit).toBe(true);
    expect((await req(h.t1, 'DELETE', `/courses/${c.id}`)).statusCode).toBe(404);
    expect((await req(h.t1, 'PUT', `/courses/${c.id}/staff/${ids.t2}`, { role: 'editor' })).statusCode).toBe(403);

    // Removing the assignment ends access.
    await req(h.sc, 'DELETE', `/courses/${c.id}/staff/${ids.t1}`);
    expect((await req(h.t1, 'GET', `/courses/${c.id}`)).statusCode).toBe(404);
  });

  it('drops assignments when the teacher is unlinked, leaves, or stops being a teacher', async () => {
    const { h, ids, req, course, linkActive } = await setup();
    const c = await course();
    const assign = async () => {
      const organizationId = await linkActive();
      await req(h.sc, 'PUT', `/courses/${c.id}/staff/${ids.t1}`, { role: 'editor' });
      expect((await req(h.t1, 'GET', `/courses/${c.id}`)).statusCode).toBe(200);
      return organizationId;
    };
    await assign();
    expect((await req(h.sc, 'DELETE', `/organization/teachers/${ids.t1}`)).json<{ teachers: unknown[] }>().teachers).toHaveLength(0);
    expect((await req(h.t1, 'GET', `/courses/${c.id}`)).statusCode).toBe(404);

    const organizationId = await assign();
    expect((await req(h.t1, 'DELETE', `/me/organizations/${organizationId}`)).json<{ items: unknown[] }>().items).toHaveLength(0);
    expect((await req(h.t1, 'GET', `/courses/${c.id}`)).statusCode).toBe(404);

    await assign();
    expect((await req(h.admin, 'PATCH', `/admin/users/${ids.t1}`, { role: 'student' })).statusCode).toBe(200);
    expect((await req(h.sc, 'GET', '/organization/teachers')).json<{ teachers: unknown[] }>().teachers).toHaveLength(0);
    expect((await req(h.sc, 'GET', `/courses/${c.id}/staff`)).json<{ staff: unknown[] }>().staff).toHaveLength(0);
  });
});

describe('organization classes', () => {
  type Classes = { classes: { id: string; name: string; students: { id: string; status: string }[]; courses: { id: string }[] }[]; courses: { id: string }[] };

  it('gives a class\u2019s active students the courses assigned to it, and takes access away again', async () => {
    const { h, ids, req, course } = await setup();
    const c = await course();
    await db.delete(courseMembers); // student1 starts with no direct membership
    // 404 = no access; anything else (here 409 NO_PARTS: the fixture has no parts) means the student got in.
    const learn = async (who: H) => ((await req(who, 'POST', `/courses/${c.id}/learn`)).statusCode === 404 ? 404 : 'in');

    // Only organizations manage classes.
    expect((await req(h.t1, 'GET', '/organization/classes')).statusCode).toBe(403);
    expect((await req(h.s1, 'POST', '/organization/classes', { name: 'X' })).statusCode).toBe(403);
    const created = await req(h.sc, 'POST', '/organization/classes', { name: 'Grade 10 A' });
    expect(created.statusCode).toBe(201);
    const cls = created.json<Classes>().classes[0]?.id ?? '';
    expect((await req(h.sc, 'POST', '/organization/classes', { name: 'Grade 10 A' })).statusCode).toBe(409);

    // Another organization can't see or change this class, nor assign its course to its own class.
    expect((await req(h.sc2, 'GET', '/organization/classes')).json<Classes>().classes).toHaveLength(0);
    expect((await req(h.sc2, 'PUT', `/organization/classes/${cls}/courses/${c.id}`)).statusCode).toBe(404);
    const other = (await req(h.sc2, 'POST', '/organization/classes', { name: 'B' })).json<Classes>().classes[0]?.id ?? '';
    expect((await req(h.sc2, 'PUT', `/organization/classes/${other}/courses/${c.id}`)).statusCode).toBe(404);
    expect((await req(h.sc, 'POST', `/organization/classes/${cls}/students/link`, { identifier: 'teacher1' })).statusCode).toBe(404); // students only

    // A linked student is pending until they accept; then the assigned course opens.
    expect((await req(h.sc, 'PUT', `/organization/classes/${cls}/courses/${c.id}`)).statusCode).toBe(200);
    await req(h.sc, 'POST', `/organization/classes/${cls}/students/link`, { identifier: 'student1' });
    expect(await learn(h.s1)).toBe(404);
    const mine = (await req(h.s1, 'GET', '/me/classes')).json<{ items: { id: string; status: string; organization: string }[] }>().items;
    expect(mine).toMatchObject([{ id: cls, status: 'pending', organization: 'North Organization' }]);
    await req(h.s1, 'POST', `/me/classes/${cls}/accept`);
    expect(await learn(h.s1)).toBe('in');

    // Unassigning the course (or removing the student) takes the class-made access away.
    await req(h.sc, 'DELETE', `/organization/classes/${cls}/courses/${c.id}`);
    expect(await learn(h.s1)).toBe(404);
    await req(h.sc, 'PUT', `/organization/classes/${cls}/courses/${c.id}`);
    expect(await learn(h.s1)).toBe('in');
    await req(h.sc, 'DELETE', `/organization/classes/${cls}/students/${ids.s1}`);
    expect(await learn(h.s1)).toBe(404);

    // An organization-created student is active at once; deleting the class removes its access.
    const made = await req(h.sc, 'POST', `/organization/classes/${cls}/students`, { username: 'kid1', displayName: 'Kid One' });
    expect(made.statusCode).toBe(201);
    expect(made.json<{ temporaryPassword: string }>().temporaryPassword.length).toBeGreaterThan(8);
    const kid = (await db.select({ id: users.id }).from(users).where(eq(users.username, 'kid1')))[0]?.id ?? '';
    expect(await db.select().from(courseMembers).where(eq(courseMembers.userId, kid))).toHaveLength(1);
    await req(h.sc, 'DELETE', `/organization/classes/${cls}`);
    expect(await db.select().from(courseMembers).where(eq(courseMembers.userId, kid))).toHaveLength(0);
  });

  it('lists only students connected to the organization, with their classes, and never another organization\u2019s', async () => {
    const { h, ids, req, course } = await setup();
    type List = { items: { id: string; displayName: string; classes: { name: string; status: string }[] }[] };
    const list = async (who: H, q = '') => (await req(who, 'GET', `/organization/students?q=${encodeURIComponent(q)}`)).json<List>().items;
    expect(await list(h.sc)).toEqual([]); // a new organization sees no one
    expect((await req(h.t1, 'GET', '/organization/students')).statusCode).toBe(403);
    await course(); // student1 joins one of its courses
    expect((await list(h.sc)).map((x) => x.id)).toEqual([ids.s1]);
    const cls = (await req(h.sc, 'POST', '/organization/classes', { name: 'Grade 4' })).json<Classes>().classes[0]?.id ?? '';
    await req(h.sc, 'POST', `/organization/classes/${cls}/students/link`, { identifier: 'student1' });
    expect((await list(h.sc))[0]?.classes).toEqual([{ id: cls, name: 'Grade 4', status: 'pending' }]);
    expect(await list(h.sc, 'nobody-matches')).toEqual([]);
    expect(await list(h.sc2)).toEqual([]);
  });

  it('lists students to pick (everyone not in the class, connected first) and requests several at once', async () => {
    const { h, ids, req, course } = await setup();
    await createUser('student', 'student2', { displayName: 'Omar Said', email: 'omar@kids.test' });
    type Dir = { items: { id: string; username: string; connected: boolean }[] };
    const cls = (await req(h.sc, 'POST', '/organization/classes', { name: 'Grade 4' })).json<Classes>().classes[0]?.id ?? '';
    const dir = async (q = '', who: H = h.sc, id = cls) => req(who, 'GET', `/organization/classes/${id}/students/directory?q=${encodeURIComponent(q)}`);
    const open = (await dir()).json<Dir>().items;
    expect(open.map((i) => i.username).sort()).toEqual(['student1', 'student2']);
    expect(open.every((i) => !i.connected)).toBe(true);
    expect(JSON.stringify(open)).not.toContain('kids.test'); // never the email
    const found = (await dir('omar')).json<Dir>().items;
    expect(found).toMatchObject([{ username: 'student2', connected: false }]);
    await course(); // student1 joins a course: listed first as connected
    expect((await dir()).json<Dir>().items).toMatchObject([{ id: ids.s1, connected: true }, { username: 'student2', connected: false }]);
    expect((await dir('', h.sc2)).statusCode).toBe(404); // another organization's class
    expect((await dir('', h.t1)).statusCode).toBe(403);

    const s2 = found[0]?.id ?? '';
    const sent = await req(h.sc, 'POST', `/organization/classes/${cls}/students/requests`, { studentIds: [ids.s1, s2, ids.t1] });
    expect(sent.json<Classes>().classes[0]?.students.map((x) => x.status)).toEqual(['pending', 'pending']); // the teacher id is ignored
    expect(JSON.stringify(sent.json())).not.toContain('kids.test'); // no email until the student accepts
    expect((await req(h.sc, 'POST', `/organization/classes/${cls}/students/requests`, { studentIds: [ids.s1] })).statusCode).toBe(409);
    expect((await dir('omar')).json<Dir>().items).toEqual([]); // already in the class
    expect((await req(h.sc2, 'POST', `/organization/classes/${cls}/students/requests`, { studentIds: [s2] })).statusCode).toBe(404);
  });

  it('keeps a student\u2019s direct membership when a class stops granting the course', async () => {
    const { h, ids, req, course } = await setup();
    const c = await course(); // student1 joined directly
    const cls = (await req(h.sc, 'POST', '/organization/classes', { name: 'A' })).json<Classes>().classes[0]?.id ?? '';
    await req(h.sc, 'PUT', `/organization/classes/${cls}/courses/${c.id}`);
    await req(h.sc, 'POST', `/organization/classes/${cls}/students/link`, { identifier: 'student1' });
    await req(h.s1, 'POST', `/me/classes/${cls}/accept`);
    await req(h.sc, 'DELETE', `/organization/classes/${cls}`);
    expect(await db.select().from(courseMembers).where(eq(courseMembers.userId, ids.s1))).toHaveLength(1);
  });
});
