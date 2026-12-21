import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { llmSettings } from '../src/db/schema.js';
import type { LlmEvent, LlmProvider } from '../src/modules/ai/llm.js';
import { db, fakeProvider, makeApp, resetDbBeforeEach, sseEvents } from './helpers.js';

resetDbBeforeEach();

const activate = () => db.insert(llmSettings).values({ id: 1, activeModelKey: 'gemini-flash' });
const ask = (app: Awaited<ReturnType<typeof makeApp>>, guestId: string, content = 'What should I learn for physics?') =>
  app.inject({ method: 'POST', url: '/api/v1/guest/chat', headers: { 'x-guest-id': guestId }, payload: { messages: [{ role: 'user', content }] } });

describe('guest chat (not signed in)', () => {
  it('allows exactly 5 messages per guest, enforced on the server', async () => {
    const app = await makeApp();
    await activate();
    const guest = randomUUID();
    for (let i = 1; i <= 5; i++) {
      const res = await ask(app, guest);
      expect(res.statusCode).toBe(200);
      expect(sseEvents(res.body).find((e) => e.event === 'done')?.data.remaining).toBe(5 - i);
    }
    const sixth = await ask(app, guest);
    expect(sixth.statusCode).toBe(429);
    expect(sixth.json().error.code).toBe('GUEST_LIMIT_REACHED');
    const quota = await app.inject({ method: 'GET', url: '/api/v1/guest/quota', headers: { 'x-guest-id': guest } });
    expect(quota.json()).toEqual({ limit: 5, remaining: 0 });
    // A different guest still has its own allowance.
    expect((await ask(app, randomUUID())).statusCode).toBe(200);
  });

  it('caps a single IP per day so rotating guest ids does not bypass the limit', async () => {
    const app = await makeApp({ GUEST_IP_DAILY_LIMIT: '3' });
    await activate();
    for (let i = 0; i < 3; i++) expect((await ask(app, randomUUID())).statusCode).toBe(200);
    expect((await ask(app, randomUUID())).statusCode).toBe(429);
  });

  it('requires a guest id and validates the history', async () => {
    const app = await makeApp();
    await activate();
    expect((await app.inject({ method: 'POST', url: '/api/v1/guest/chat', payload: { messages: [{ role: 'user', content: 'hi' }] } })).statusCode).toBe(400);
    const g = randomUUID();
    const bad = await app.inject({ method: 'POST', url: '/api/v1/guest/chat', headers: { 'x-guest-id': g }, payload: { messages: [{ role: 'assistant', content: 'hi' }] } });
    expect(bad.statusCode).toBe(400);
    const tooMany = Array.from({ length: 13 }, () => ({ role: 'user', content: 'x' }));
    expect((await app.inject({ method: 'POST', url: '/api/v1/guest/chat', headers: { 'x-guest-id': g }, payload: { messages: tooMany } })).statusCode).toBe(400);
  });

  it('does not charge the guest when AI is not configured or the provider fails before answering', async () => {
    const app = await makeApp();
    const g = randomUUID();
    expect((await ask(app, g)).json().error.code).toBe('AI_NOT_CONFIGURED');
    const failing: LlmProvider = {
      ...fakeProvider('gemini-flash'),
      async *stream(): AsyncIterable<LlmEvent> {
        await Promise.resolve();
        yield* [];
        throw new Error('boom');
      },
    };
    const app2 = await makeApp({}, [failing, fakeProvider('gpt-sol', { ready: false })]);
    await activate();
    const res = await ask(app2, g);
    expect(sseEvents(res.body).some((e) => e.event === 'error')).toBe(true);
    expect((await app2.inject({ method: 'GET', url: '/api/v1/guest/quota', headers: { 'x-guest-id': g } })).json().remaining).toBe(5);
  });

  it('uses the guest prompt, stores no conversation, and logs usage without a user', async () => {
    const provider = fakeProvider('gemini-flash');
    const app = await makeApp({}, [provider, fakeProvider('gpt-sol', { ready: false })]);
    await activate();
    await ask(app, randomUUID());
    const req = provider.calls[0] as { system: string };
    expect(req.system).toContain('course guide');
    expect(req.system).toContain('never invent');
    const rows = await db.query.aiUsage.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.userId).toBeNull();
    expect(rows[0]?.feature).toBe('guest_chat');
    expect(await db.query.conversations.findMany()).toHaveLength(0);
  });
});
