import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireUser } from '../../shared/http/access.js';
import { CHUNK_BYTES } from '../../shared/storage.js';
import type { CoursesService } from './courses.service.js';
import { partKey } from './courses.schemas.js';
import type { VideosService } from './videos.service.js';

const teacher = { access: { roles: ['teacher', 'admin', 'organization'] as const } };
// Playback for members too; the service allows only the owner and members (else 404).
const learner = { access: { roles: ['admin', 'teacher', 'student', 'organization'] as const } };
const tags = ['videos'];
const idParam = z.object({ id: z.uuid() });
const MAX_CAPTIONS_BYTES = 512 * 1024;

export const videoView = z.object({
  id: z.uuid(),
  partKey: z.string(),
  fileName: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().int(),
  required: z.boolean(),
  hasCaptions: z.boolean(),
  status: z.enum(['uploading', 'ready']),
  receivedBytes: z.number().int(),
});

/** "bytes=N-" or "bytes=N-M" (what <video> sends); anything else streams the whole file. */
export function parseRange(header: string | undefined): { start: number; end?: number } | undefined {
  const m = /^bytes=(\d{1,15})-(\d{0,15})$/.exec(header ?? '');
  if (!m) return undefined;
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : undefined;
  if (end !== undefined && end < start) return undefined;
  return { start, end };
}

/** Teaching-part videos: teacher-only today (course owner ⇒ else 404). */
export const videosRoutes: FastifyPluginAsyncZod<{ videos: VideosService; courses: CoursesService }> = async (app, { videos, courses }) => {
  // Encapsulated in this plugin: raw chunks and caption files are only accepted by the routes below.
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body);
  });
  app.addContentTypeParser('text/vtt', { parseAs: 'string' }, (_req, body, done) => {
    done(null, body);
  });

  app.get('/lessons/:id/videos', { config: teacher, schema: { tags, params: idParam, response: { 200: z.object({ items: z.array(videoView) }) } } }, async (req) => ({
    items: await videos.list(requireUser(req), req.params.id),
  }));

  app.post(
    '/lessons/:id/videos',
    {
      config: { ...teacher, rateLimit: { max: 20, timeWindow: '1 minute' } },
      schema: {
        tags,
        params: idParam,
        body: z.object({ partKey, fileName: z.string().trim().min(1).max(200), sizeBytes: z.number().int().positive(), required: z.boolean().optional() }),
        response: { 201: videoView.extend({ chunkBytes: z.number().int() }) },
      },
    },
    async (req, reply) => {
      const owner = requireUser(req);
      const keys = await courses.partKeys(owner, req.params.id);
      return reply.code(201).send(await videos.begin(owner, req.params.id, keys, req.body));
    },
  );

  app.get('/videos/:id', { config: teacher, schema: { tags, params: idParam, response: { 200: videoView } } }, (req) => videos.get(requireUser(req), req.params.id));

  app.put(
    '/videos/:id/chunks',
    {
      // A 500 MB video is ~84 chunks; retries included.
      config: { ...teacher, rateLimit: { max: 400, timeWindow: '1 minute' } },
      bodyLimit: CHUNK_BYTES,
      schema: {
        tags,
        params: idParam,
        querystring: z.object({ offset: z.coerce.number().int().min(0) }),
        headers: z.object({ 'content-type': z.literal('application/octet-stream') }),
        body: z.instanceof(Buffer),
        response: { 200: videoView },
      },
    },
    (req) => videos.chunk(requireUser(req), req.params.id, req.query.offset, req.body),
  );

  app.patch(
    '/videos/:id',
    { config: teacher, schema: { tags, params: idParam, body: z.object({ required: z.boolean() }), response: { 200: videoView } } },
    (req) => videos.update(requireUser(req), req.params.id, req.body),
  );

  app.put(
    '/videos/:id/captions',
    {
      config: teacher,
      bodyLimit: MAX_CAPTIONS_BYTES,
      schema: { tags, params: idParam, headers: z.object({ 'content-type': z.literal('text/vtt') }), body: z.string(), response: { 200: videoView } },
    },
    (req) => videos.setCaptions(requireUser(req), req.params.id, req.body),
  );

  app.delete('/videos/:id/captions', { config: teacher, schema: { tags, params: idParam, response: { 200: videoView } } }, (req) => videos.setCaptions(requireUser(req), req.params.id, null));

  app.delete('/videos/:id', { config: teacher, schema: { tags, params: idParam } }, async (req, reply) => {
    await videos.remove(requireUser(req), req.params.id);
    return reply.code(204).send();
  });

  // Streamed with byte ranges so <video> can seek; locked down like reference images (exact type, nosniff, sandbox).
  app.get(
    '/videos/:id/stream',
    { config: { ...learner, rateLimit: { max: 600, timeWindow: '1 minute' } }, schema: { tags, params: idParam, response: { 200: z.any().describe('video/mp4 | video/webm'), 206: z.any() } } },
    async (req, reply) => {
      const range = parseRange(req.headers.range);
      const out = await videos.stream(requireUser(req), req.params.id, range);
      reply
        .type(out.mimeType)
        .header('accept-ranges', 'bytes')
        .header('content-length', String(out.end - out.start + 1))
        .header('x-content-type-options', 'nosniff')
        .header('content-security-policy', "default-src 'none'; sandbox")
        .header('cache-control', 'private, no-store');
      if (range) reply.code(206).header('content-range', `bytes ${out.start}-${out.end}/${out.size}`);
      return reply.send(out.body);
    },
  );

  app.get('/videos/:id/captions', { config: learner, schema: { tags, params: idParam, response: { 200: z.string() } } }, async (req, reply) => {
    const vtt = await videos.captions(requireUser(req), req.params.id);
    return reply.type('text/vtt; charset=utf-8').header('x-content-type-options', 'nosniff').header('cache-control', 'private, no-store').send(vtt);
  });
};
