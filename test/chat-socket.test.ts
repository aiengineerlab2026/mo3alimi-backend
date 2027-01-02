import { io as connect, type Socket } from 'socket.io-client';
import { afterEach, describe, expect, it } from 'vitest';
import { llmSettings } from '../src/db/schema.js';
import { CHAT_SOCKET_PATH } from '../src/modules/chat/chat.socket.js';
import { createUser, db, fakeProvider, login, makeApp, resetDbBeforeEach } from './helpers.js';

resetDbBeforeEach();

const ORIGIN = 'https://app.mo3alimi.test'; // makeApp's CORS_ORIGINS
type Ev = { id: string; event: string; data: Record<string, unknown> };
const open: Socket[] = [];
afterEach(() => {
  for (const s of open.splice(0)) s.close();
});

async function setup() {
  const gemini = fakeProvider('gemini-flash', { reply: 'Fractions are parts of a whole.' });
  const app = await makeApp({}, [gemini, fakeProvider('gpt-sol', { ready: false })]);
  await db.insert(llmSettings).values({ id: 1, activeModelKey: 'gemini-flash' });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  const url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  await createUser('teacher', 'tea');
  await createUser('teacher', 'teb');
  const ticket = async (h: Record<string, string>) => (await app.inject({ method: 'POST', url: '/api/v1/auth/socket-ticket', headers: h })).json<{ ticket: string }>().ticket;
  const conversation = async (h: Record<string, string>) => (await app.inject({ method: 'POST', url: '/api/v1/conversations', headers: h })).json<{ id: string }>().id;
  /** Resolves with the socket once connected, or the connect error's message. */
  const join = (auth: Record<string, unknown>, origin = ORIGIN) =>
    new Promise<Socket | string>((resolve) => {
      const s = connect(url, { path: CHAT_SOCKET_PATH, transports: ['websocket'], auth, extraHeaders: { origin }, reconnection: false, forceNew: true });
      open.push(s);
      s.on('connect', () => {
        resolve(s);
      });
      s.on('connect_error', (e) => {
        resolve(e.message);
      });
    });
  /** Sends one message and collects its events until done or error. */
  const ask = (s: Socket, conversationId: string, content = 'What are fractions?') =>
    new Promise<Ev[]>((resolve) => {
      const id = crypto.randomUUID();
      const got: Ev[] = [];
      s.on('chat', (e: Ev) => {
        if (e.id !== id) return;
        got.push(e);
        if (e.event === 'done' || e.event === 'error') resolve(got);
      });
      s.emit('chat:send', { id, conversationId, content });
    });
  return { app, gemini, ticket, conversation, join, ask };
}

describe('chat socket', () => {
  it('needs a fresh one-use ticket from an allowed origin, and streams only the owner’s conversation', async () => {
    const { app, ticket, conversation, join, ask } = await setup();
    const a = await login(app, 'tea');
    const b = await login(app, 'teb');
    expect((await app.inject({ method: 'POST', url: '/api/v1/auth/socket-ticket' })).statusCode).toBe(401);

    expect(await join({})).toBe('UNAUTHENTICATED');
    expect(await join({ ticket: 'made-up' })).toBe('UNAUTHENTICATED');
    expect(typeof (await join({ ticket: await ticket(a) }, 'https://evil.example'))).toBe('string'); // origin refused

    const t = await ticket(a);
    const s = await join({ ticket: t });
    expect(typeof s).not.toBe('string');
    expect(await join({ ticket: t })).toBe('UNAUTHENTICATED'); // spent
    const sock = s as Socket;

    const mine = await ask(sock, await conversation(a));
    expect(mine.filter((e) => e.event === 'delta').map((e) => e.data.text).join('')).toBe('Fractions are parts of a whole.');
    expect(mine.at(-1)?.event).toBe('done');

    // Another user's conversation looks missing, and nothing of it is streamed.
    const theirs = await ask(sock, await conversation(b));
    expect(theirs).toEqual([expect.objectContaining({ event: 'error', data: expect.objectContaining({ code: 'NOT_FOUND' }) as unknown })]);
    await app.close();
  }, 20_000);

  it('stops answering once the session is logged out', async () => {
    const { app, ticket, conversation, join, ask } = await setup();
    const a = await login(app, 'tea');
    const sock = (await join({ ticket: await ticket(a) })) as Socket;
    const id = await conversation(a);
    expect((await app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: a })).statusCode).toBe(204);
    const after = await ask(sock, id);
    expect(after.at(-1)?.data.code).toBe('UNAUTHENTICATED');
    await app.close();
  }, 20_000);
});
