import { describe, expect, it } from 'vitest';
import { createUser, login, makeApp, resetDbBeforeEach } from './helpers.js';

resetDbBeforeEach();

describe('prompts catalog', () => {
  it('rejects unauthenticated callers', async () => {
    const app = await makeApp();
    const res = await app.inject({ method: 'GET', url: '/api/v1/prompts' });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('UNAUTHENTICATED');
    await app.close();
  });

  it('returns section-generation templates to any signed-in role', async () => {
    const app = await makeApp();
    for (const role of ['teacher', 'student', 'admin'] as const) {
      const creds = await createUser(role, `${role}-prompts`);
      const headers = await login(app, creds.username, creds.password);
      const res = await app.inject({ method: 'GET', url: '/api/v1/prompts', headers });
      expect(res.statusCode).toBe(200);
      const { items } = res.json<{ items: { id: string; kind: string; body: string }[] }>();
      expect(items.map((i) => i.id)).toEqual(['section-storyline', 'section-system', 'section-user', 'section-grounding-none', 'section-grounding-refs', 'section-review', 'tutor-system', 'section-diagram-regenerate', 'section-flow-assist', 'section-story-assist']);
      expect(items[0]?.kind).toBe('system');
      expect(items.find((i) => i.id === 'section-system')?.body).toContain('instructional designer');
      expect(items.some((i) => i.body.includes('{teacherRequest}'))).toBe(true);
    }
    await app.close();
  });

  it('lets a signed-in user remove a prompt from their own list only', async () => {
    const app = await makeApp();
    const a = await createUser('teacher', 'teacher-del');
    const b = await createUser('teacher', 'teacher-other');
    const ha = await login(app, a.username, a.password);
    const hb = await login(app, b.username, b.password);

    expect((await app.inject({ method: 'DELETE', url: '/api/v1/prompts/section-user' })).statusCode).toBe(401);

    const gone = await app.inject({ method: 'DELETE', url: '/api/v1/prompts/section-user', headers: ha });
    expect(gone.statusCode).toBe(204);
    expect(gone.body).toBeFalsy();

    const after = (await app.inject({ method: 'GET', url: '/api/v1/prompts', headers: ha })).json<{ items: { id: string }[] }>();
    expect(after.items.map((i) => i.id)).not.toContain('section-user');
    expect(after.items.map((i) => i.id)).toContain('section-system');

    const other = (await app.inject({ method: 'GET', url: '/api/v1/prompts', headers: hb })).json<{ items: { id: string }[] }>();
    expect(other.items.map((i) => i.id)).toContain('section-user');

    expect((await app.inject({ method: 'DELETE', url: '/api/v1/prompts/section-user', headers: ha })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: '/api/v1/prompts/nope', headers: ha })).statusCode).toBe(400);
    await app.close();
  });
});
