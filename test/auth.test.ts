import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import { auditLogs, users } from '../src/db/schema.js';
import { createAuthService } from '../src/modules/auth/auth.service.js';
import { hashPassword } from '../src/modules/auth/password.js';
import { createUser, db, login, makeApp, resetDbBeforeEach } from './helpers.js';

resetDbBeforeEach();

const reg = { role: 'teacher', username: 'nour', email: 'nour@example.test', displayName: 'Nour', password: 'a-long-password-123' };

describe('auth', () => {
  it('registers a teacher and returns a session usable for /me', async () => {
    const app = await makeApp();
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/register', payload: reg });
    expect(res.statusCode).toBe(201);
    const { token, user } = res.json<{ token: string; user: { role: string } }>();
    expect(user.role).toBe('teacher');
    expect(res.body).not.toContain('passwordHash');
    const me = await app.inject({ url: '/api/v1/auth/me', headers: { authorization: `Bearer ${token}` } });
    expect(me.json().username).toBe('nour');
    // Password is stored hashed (argon2id), never in clear.
    const [row] = await db.select().from(users).where(eq(users.username, 'nour'));
    expect(row?.passwordHash.startsWith('$argon2id$')).toBe(true);
    await app.close();
  });

  it('registers an organization account', async () => {
    const app = await makeApp();
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/register', payload: { ...reg, role: 'organization' } });
    expect(res.statusCode).toBe(201);
    expect(res.json<{ user: { role: string } }>().user.role).toBe('organization');
    await app.close();
  });

  it('stores a student\u2019s grade as free text, and no grade for other roles', async () => {
    const app = await makeApp();
    await app.inject({ method: 'POST', url: '/api/v1/auth/register', payload: { ...reg, role: 'student', username: 'kid', email: 'kid@example.test', grade: '  Grade 7 ' } });
    await app.inject({ method: 'POST', url: '/api/v1/auth/register', payload: { ...reg, grade: 'Grade 7' } });
    const grade = async (u: string) => (await db.select({ g: users.grade }).from(users).where(eq(users.username, u)))[0]?.g;
    expect(await grade('kid')).toBe('Grade 7');
    expect(await grade('nour')).toBe('');
    expect((await app.inject({ method: 'POST', url: '/api/v1/auth/register', payload: { ...reg, role: 'student', username: 'kid2', email: 'k2@example.test', grade: 'x'.repeat(41) } })).statusCode).toBe(400);
    await app.close();
  });

  it('never allows self-registration as admin', async () => {
    const app = await makeApp();
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/register', payload: { ...reg, role: 'admin' } });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it('rejects weak passwords and duplicate accounts without saying which field clashed', async () => {
    const app = await makeApp();
    expect((await app.inject({ method: 'POST', url: '/api/v1/auth/register', payload: { ...reg, password: 'short' } })).statusCode).toBe(400);
    await app.inject({ method: 'POST', url: '/api/v1/auth/register', payload: reg });
    const dup = await app.inject({ method: 'POST', url: '/api/v1/auth/register', payload: { ...reg, username: 'other' } });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error.message).not.toMatch(/email/i);
    await app.close();
  });

  it('returns the same error for unknown user and wrong password', async () => {
    await createUser('student', 'sara');
    const app = await makeApp();
    const a = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { username: 'sara', password: 'wrong-password' } });
    const b = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { username: 'ghost', password: 'wrong-password' } });
    expect(a.statusCode).toBe(401);
    expect(a.json().error.message).toBe(b.json().error.message);
    await app.close();
  });

  it('accepts login by email and blocks disabled accounts', async () => {
    await createUser('student', 'sara');
    await createUser('student', 'off', { disabled: true });
    const app = await makeApp();
    expect((await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { username: 'SARA@example.test', password: 'correct-horse-battery' } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { username: 'off', password: 'correct-horse-battery' } })).statusCode).toBe(401);
    await app.close();
  });

  it('only accepts the dev-seeded admin/admin in development', async () => {
    await db.insert(users).values({ username: 'admin', displayName: 'Admin', role: 'admin', passwordHash: await hashPassword('admin'), devSeed: true });
    const prod = await makeApp({ NODE_ENV: 'production', DATABASE_SSL: 'verify', CORS_ORIGINS: 'https://app.mo3alimi.test' });
    expect((await prod.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { username: 'admin', password: 'admin' } })).statusCode).toBe(401);
    await prod.close();
    const dev = await makeApp({ NODE_ENV: 'development' });
    expect((await dev.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { username: 'admin', password: 'admin' } })).statusCode).toBe(200);
    await dev.close();
  });

  it('logs out by revoking the session', async () => {
    await createUser('student', 'sara');
    const app = await makeApp();
    const headers = await login(app, 'sara');
    expect((await app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers })).statusCode).toBe(204);
    expect((await app.inject({ url: '/api/v1/auth/me', headers })).statusCode).toBe(401);
    await app.close();
  });

  it('forces a password change before anything else, then revokes other sessions', async () => {
    await createUser('admin', 'root', { mustChangePassword: true });
    const app = await makeApp();
    const headers = await login(app, 'root');
    const other = await login(app, 'root');
    expect((await app.inject({ url: '/api/v1/admin/users', headers })).json().error.code).toBe('PASSWORD_CHANGE_REQUIRED');
    const change = await app.inject({ method: 'POST', url: '/api/v1/auth/password', headers, payload: { currentPassword: 'correct-horse-battery', newPassword: 'brand-new-password-1' } });
    expect(change.statusCode).toBe(204);
    expect((await app.inject({ url: '/api/v1/admin/users', headers })).statusCode).toBe(200);
    expect((await app.inject({ url: '/api/v1/auth/me', headers: other })).statusCode).toBe(401);
    await app.close();
  });

  it('resets a password with a single-use token and revokes sessions', async () => {
    await createUser('student', 'sara');
    const app = await makeApp();
    const headers = await login(app, 'sara');
    // Unknown email gets the same 202.
    expect((await app.inject({ method: 'POST', url: '/api/v1/auth/password-reset/request', payload: { email: 'nobody@example.test' } })).statusCode).toBe(202);
    const service = createAuthService(db, loadEnv({ NODE_ENV: 'test' }), { warn: () => {} });
    const link = await service.requestPasswordReset('sara@example.test');
    const token = link?.split('#token=')[1] ?? '';
    const confirm = (t: string) => app.inject({ method: 'POST', url: '/api/v1/auth/password-reset/confirm', payload: { token: t, newPassword: 'brand-new-password-1' } });
    expect((await confirm(token)).statusCode).toBe(204);
    expect((await confirm(token)).statusCode).toBe(400); // single use
    expect((await app.inject({ url: '/api/v1/auth/me', headers })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { username: 'sara', password: 'brand-new-password-1' } })).statusCode).toBe(200);
    const actions = (await db.select().from(auditLogs)).map((a) => a.action);
    expect(actions).toContain('auth.password_reset');
    await app.close();
  });

  it('rate limits login attempts', async () => {
    const app = await makeApp();
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) {
      codes.push((await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { username: 'x', password: 'y' } })).statusCode);
    }
    expect(codes.at(-1)).toBe(429);
    await app.close();
  });
});

describe('profile', () => {
  it('needs a session', async () => {
    const app = await makeApp();
    expect((await app.inject({ url: '/api/v1/auth/profile' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'PATCH', url: '/api/v1/auth/profile', payload: { displayName: 'x', email: 'x@example.test' } })).statusCode).toBe(401);
    await app.close();
  });

  it('returns only the caller\'s own name and email, and updates the name without a password', async () => {
    await createUser('student', 'sara');
    await createUser('student', 'omar');
    const app = await makeApp();
    const headers = await login(app, 'sara');
    const me = await app.inject({ url: '/api/v1/auth/profile', headers });
    expect(me.json()).toEqual({ username: 'sara', displayName: 'sara', email: 'sara@example.test' });
    expect(me.body).not.toContain('passwordHash');
    const res = await app.inject({ method: 'PATCH', url: '/api/v1/auth/profile', headers, payload: { displayName: 'Sara A', email: 'sara@example.test' } });
    expect(res.statusCode).toBe(200);
    expect(res.json().displayName).toBe('Sara A');
    const [omar] = await db.select().from(users).where(eq(users.username, 'omar'));
    expect(omar?.displayName).toBe('omar');
    await app.close();
  });

  it('requires the current password to change the email and hides which account owns a taken one', async () => {
    await createUser('teacher', 'nour');
    await createUser('teacher', 'lina');
    const app = await makeApp();
    const headers = await login(app, 'nour');
    const body = { displayName: 'nour', email: 'new@example.test' };
    expect((await app.inject({ method: 'PATCH', url: '/api/v1/auth/profile', headers, payload: body })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PATCH', url: '/api/v1/auth/profile', headers, payload: { ...body, currentPassword: 'wrong-password' } })).statusCode).toBe(400);
    const taken = await app.inject({ method: 'PATCH', url: '/api/v1/auth/profile', headers, payload: { ...body, email: 'lina@example.test', currentPassword: 'correct-horse-battery' } });
    expect(taken.statusCode).toBe(409);
    expect(taken.body).not.toContain('lina');
    const ok = await app.inject({ method: 'PATCH', url: '/api/v1/auth/profile', headers, payload: { ...body, currentPassword: 'correct-horse-battery' } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().email).toBe('new@example.test');
    const logged = await db.select().from(auditLogs).where(eq(auditLogs.action, 'auth.profile_updated'));
    expect(logged).toHaveLength(1);
    await app.close();
  });
});
