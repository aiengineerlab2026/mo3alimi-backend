import { sql } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Env } from '../../config/env.js';
import type { Db } from '../../db/client.js';
import { guestQuota } from '../../db/schema.js';
import { AppError } from '../../shared/http/errors.js';
import type { AiService } from '../ai/ai.service.js';

// Guests are anonymous and may be minors: nothing is stored except counters; chat history lives only in the browser.
const SYSTEM =
  "You are Mo3alimi's course guide (معلمي) for visitors who are not signed in, who may be minors. Help them work out what to learn and what kind of course fits (subject, grade, curriculum, language, level). You do not have access to the course catalog yet: never name specific courses, teachers, prices or links, and never invent any. Suggest they search the catalog or sign up to join a course with a code from their teacher. Reply in the visitor's language (Arabic or English). Stay on educational topics. Never ask for personal information such as name, organization, phone or email. Keep every answer short and to the point: at most about 4 sentences or 5 short bullet points; more detail only when asked, and still brief.";

const guestHeader = z.object({ 'x-guest-id': z.uuid() });
const guestBody = z.object({
  messages: z
    .array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().trim().min(1).max(2000) }))
    .min(1)
    .max(12)
    .refine((m) => m.at(-1)?.role === 'user', 'last message must be from the user'),
});
const LIFETIME = '1970-01-01';

export const guestRoutes: FastifyPluginAsyncZod<{ db: Db; ai: AiService; env: Env }> = async (app, { db, ai, env }) => {
  const used = async (guestId: string) => {
    const r = await db.execute<{ count: number }>(sql`select count from ${guestQuota} where key = ${'g:' + guestId}`);
    return r.rows[0]?.count ?? 0;
  };

  /** Atomically consume one unit; returns the new count. Per-IP counters reset daily, per-guest ones never. */
  const consume = async (key: string, daily: boolean) => {
    const win = daily ? sql`current_date` : sql`${LIFETIME}::date`;
    const r = await db.execute<{ count: number }>(sql`
      insert into ${guestQuota} (key, window_start, count) values (${key}, ${win}, 1)
      on conflict (key) do update set
        count = case when ${guestQuota.windowStart} = excluded.window_start then ${guestQuota.count} + 1 else 1 end,
        window_start = excluded.window_start
      returning count`);
    return r.rows[0]?.count ?? 0;
  };
  const refund = (key: string) => db.execute(sql`update ${guestQuota} set count = greatest(count - 1, 0) where key = ${key}`);

  app.get(
    '/guest/quota',
    { config: { access: 'public' }, schema: { tags: ['guest'], headers: guestHeader, response: { 200: z.object({ limit: z.number(), remaining: z.number() }) } } },
    async (req) => ({ limit: env.GUEST_MESSAGE_LIMIT, remaining: Math.max(0, env.GUEST_MESSAGE_LIMIT - (await used(req.headers['x-guest-id']))) }),
  );

  /** Streams a reply (SSE: delta, done{remaining}, error). Limits are enforced here, never by the client. */
  app.post(
    '/guest/chat',
    {
      config: { access: 'public', rateLimit: { max: 10, timeWindow: '1 minute' } },
      schema: { tags: ['guest'], headers: guestHeader, body: guestBody },
    },
    async (req, reply) => {
      const gKey = `g:${req.headers['x-guest-id']}`;
      const ipKey = `ip:${req.ip}`;
      await ai.resolveActive(); // configuration errors return as JSON and cost the guest nothing

      const n = await consume(gKey, false);
      if (n > env.GUEST_MESSAGE_LIMIT) {
        await refund(gKey);
        throw new AppError(429, 'GUEST_LIMIT_REACHED', 'Free questions used up. Create an account to keep chatting.');
      }
      if ((await consume(ipKey, true)) > env.GUEST_IP_DAILY_LIMIT) {
        await Promise.all([refund(gKey), refund(ipKey)]);
        throw new AppError(429, 'GUEST_LIMIT_REACHED', 'Free questions used up. Create an account to keep chatting.');
      }
      const remaining = Math.max(0, env.GUEST_MESSAGE_LIMIT - n);

      const abort = new AbortController();
      req.raw.on('close', () => {
        abort.abort();
      });
      reply.hijack();
      reply.raw.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', connection: 'keep-alive' });
      const send = (event: string, data: unknown) => reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

      let gotText = false;
      try {
        for await (const ev of ai.stream({ userId: null, feature: 'guest_chat' }, { system: SYSTEM, messages: req.body.messages, maxOutputTokens: 800 }, abort.signal)) {
          if (ev.type === 'text') {
            gotText = true;
            send('delta', { text: ev.text });
          } else if (ev.type === 'done') send('done', { model: ev.model, remaining });
        }
      } catch (e) {
        if (!gotText) await Promise.all([refund(gKey), refund(ipKey)]); // provider failure before any answer: don't charge the guest
        if (!(e instanceof AppError)) req.log.error({ err: e }, 'guest chat failed');
        send('error', { code: e instanceof AppError ? e.code : 'INTERNAL_ERROR', remaining: gotText ? remaining : remaining + 1 });
      } finally {
        reply.raw.end();
      }
    },
  );
};
