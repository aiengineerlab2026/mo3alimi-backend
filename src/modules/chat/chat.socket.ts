import type { Server as HttpServer } from 'node:http';
import { Server } from 'socket.io';
import { z } from 'zod';
import type { AuthUser } from '../../shared/http/access.js';
import { AppError } from '../../shared/http/errors.js';
import type { AuthService } from '../auth/auth.service.js';
import type { chatReplier, ChatSend } from './chat.routes.js';

export const CHAT_SOCKET_PATH = '/api/v1/chat/socket';
const sendBody = z.object({
  id: z.string().min(1).max(64), // the client's id for this reply: every event for it carries it back
  conversationId: z.uuid(),
  content: z.string().trim().min(1).max(8000),
  attachments: z.number().int().min(0).max(5).default(0),
});
const PER_MINUTE = 20; // same as the HTTP chat route

/**
 * The assistant chat over socket.io. The browser connects here directly (Vercel can't hold sockets), so:
 * - it is authenticated by a one-use ticket from POST /auth/socket-ticket, never by the session token;
 * - the Origin must be one of CORS_ORIGINS (websocket upgrades skip CORS, so this is checked by hand);
 * - the session is re-checked before every message, so logout, expiry or a disabled account stop it;
 * - conversations are owner-scoped exactly like the HTTP route (the same replier does the work).
 */
export function attachChatSocket(server: HttpServer, deps: { origins: string[]; auth: Pick<AuthService, 'redeemSocketTicket' | 'authenticateSession'>; replier: ReturnType<typeof chatReplier>; log: { warn: (o: object, m: string) => void; error: (o: object, m: string) => void } }) {
  const io = new Server(server, {
    path: CHAT_SOCKET_PATH,
    serveClient: false,
    // ponytail: websocket only, so no sticky sessions are needed across Cloud Run instances (no long-polling fallback)
    transports: ['websocket'],
    maxHttpBufferSize: 64 * 1024,
    allowRequest: (req, done) => { done(null, !!req.headers.origin && deps.origins.includes(req.headers.origin)); },
    cors: { origin: deps.origins },
  });

  io.use((socket, next) => {
    const ticket: unknown = (socket.handshake.auth as { ticket?: unknown }).ticket;
    if (typeof ticket !== 'string' || ticket.length > 200) { next(new Error('UNAUTHENTICATED')); return; }
    deps.auth.redeemSocketTicket(ticket).then(
      (user) => {
        if (!user || user.mustChangePassword) { next(new Error('UNAUTHENTICATED')); return; }
        (socket.data as { user: AuthUser }).user = user;
        next();
      },
      () => { next(new Error('UNAUTHENTICATED')); },
    );
  });

  io.on('connection', (socket) => {
    const { sessionId } = (socket.data as { user: AuthUser }).user;
    let busy: AbortController | null = null;
    let recent: number[] = [];
    socket.on('disconnect', () => busy?.abort());
    socket.on('chat:stop', () => busy?.abort());
    socket.on('chat:send', async (raw: unknown) => {
      const parsed = sendBody.safeParse(raw);
      if (!parsed.success) return;
      const { id, conversationId, content, attachments } = parsed.data;
      const emit: ChatSend = (event, data) => socket.emit('chat', { id, event, data });
      const fail = (code: string, message: string) => { emit('error', { code, message }); };
      const user = await deps.auth.authenticateSession(sessionId).catch(() => null);
      if (!user || user.mustChangePassword) {
        fail('UNAUTHENTICATED', 'Authentication required');
        socket.disconnect(true);
        return;
      }
      const now = Date.now();
      recent = recent.filter((t) => now - t < 60_000);
      if (recent.length >= PER_MINUTE) { fail('RATE_LIMITED', 'Too many messages; wait a minute'); return; }
      if (busy) { fail('BUSY', 'Wait for the current reply'); return; }
      recent.push(now);
      const abort = new AbortController();
      busy = abort;
      try {
        const run = await deps.replier.prepare(user, conversationId, { content, attachments }, deps.log);
        await run(emit, abort.signal);
      } catch (e) {
        if (!(e instanceof AppError)) deps.log.error({ err: e }, 'chat socket failed');
        fail(e instanceof AppError ? e.code : 'INTERNAL_ERROR', e instanceof AppError ? e.message : 'Something went wrong');
      } finally {
        busy = null;
      }
    });
  });
  return io;
}
