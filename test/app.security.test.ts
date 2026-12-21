import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildApp, type App } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { db } from './helpers.js';

let app: App | undefined;
afterEach(async () => app?.close());

async function make(overrides: Record<string, string> = {}, extend?: (a: App) => void) {
  app = await buildApp(loadEnv({ LOG_LEVEL: 'silent', CORS_ORIGINS: 'https://app.mo3alimi.test', ...overrides }), { db });
  extend?.(app);
  await app.ready();
  return app;
}

describe('security baseline', () => {
  it('serves health checks with security headers', async () => {
    const res = await (await make()).inject({ method: 'GET', url: '/health/live' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('allows only configured CORS origins', async () => {
    const a = await make();
    const good = await a.inject({ url: '/health/live', headers: { origin: 'https://app.mo3alimi.test' } });
    const bad = await a.inject({ url: '/health/live', headers: { origin: 'https://evil.test' } });
    expect(good.headers['access-control-allow-origin']).toBe('https://app.mo3alimi.test');
    expect(bad.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('returns a uniform 404 body', async () => {
    const res = await (await make()).inject({ url: '/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('NOT_FOUND');
  });

  it('refuses to register a route without an access declaration', async () => {
    await expect(make({}, (a) => a.get('/undeclared', () => 'x'))).rejects.toThrow(/must declare config.access/);
  });

  it('fails closed on protected routes (authorization regression)', async () => {
    const a = await make({}, (x) => {
      x.get('/t/teacher-only', { config: { access: { roles: ['teacher'] } } }, () => ({ secret: 1 }));
    });
    const res = await a.inject({ url: '/t/teacher-only' });
    expect(res.statusCode).toBe(401);
    expect(res.body).not.toContain('secret');
  });

  it('validates input without echoing values', async () => {
    const a = await make({}, (x) => {
      x.post(
        '/t/echo',
        { config: { access: 'public' }, schema: { body: z.object({ age: z.number().int() }) } },
        (req) => req.body,
      );
    });
    const res = await a.inject({ method: 'POST', url: '/t/echo', payload: { age: 'evil<script>' } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
    expect(res.body).not.toContain('evil<script>');
  });

  it('strips fields not declared in the response schema', async () => {
    const a = await make({}, (x) => {
      x.get(
        '/t/user',
        { config: { access: 'public' }, schema: { response: { 200: z.object({ name: z.string() }) } } },
        () => ({ name: 'a', passwordHash: 'h' }),
      );
    });
    expect((await a.inject({ url: '/t/user' })).json()).toEqual({ name: 'a' });
  });

  it('masks internal errors', async () => {
    const a = await make({}, (x) => {
      x.get('/t/boom', { config: { access: 'public' } }, () => {
        throw new Error('db password=hunter2');
      });
    });
    const res = await a.inject({ url: '/t/boom' });
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('hunter2');
    expect(res.json().error.requestId).toBeTypeOf('string');
  });

  it('enforces the request body limit', async () => {
    const a = await make({}, (x) => {
      x.post('/t/sink', { config: { access: 'public' } }, () => ({}));
    });
    const res = await a.inject({ method: 'POST', url: '/t/sink', payload: { b: 'x'.repeat(1024 * 1024 + 1) } });
    expect(res.statusCode).toBe(413);
  });

  it('rate limits', async () => {
    const a = await make({ RATE_LIMIT_MAX: '2' });
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push((await a.inject({ url: '/health/live' })).statusCode);
    expect(codes).toEqual([200, 200, 429]);
  });

  it('does not expose OpenAPI in production', async () => {
    const res = await (await make({ NODE_ENV: 'production', DATABASE_SSL: 'verify' })).inject({ url: '/openapi.json' });
    expect(res.statusCode).toBe(404);
  });
});

describe('database exposure', () => {
  it('keeps every table in the private app schema with RLS enabled', async () => {
    const { rows } = await db.$client.query<{ schemaname: string; tablename: string; rowsecurity: boolean }>(
      "select schemaname, tablename, rowsecurity from pg_tables where schemaname not in ('pg_catalog','information_schema','drizzle')",
    );
    expect(rows.length).toBeGreaterThanOrEqual(8);
    for (const r of rows) {
      expect(r.schemaname).toBe('app');
      expect(r.rowsecurity).toBe(true);
    }
  });

  it('has pgvector available', async () => {
    const { rows } = await db.$client.query("select extname from pg_extension where extname = 'vector'");
    expect(rows).toHaveLength(1);
  });
});
