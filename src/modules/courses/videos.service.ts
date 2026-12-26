import { canManage, canTeach } from './course-access.js';
import { randomUUID } from 'node:crypto';
import { and, desc, eq, inArray, isNotNull, ne, notInArray, or } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { courseMembers, courseLessons, courses, partVideos } from '../../db/schema.js';
import { AppError } from '../../shared/http/errors.js';
import { CHUNK_BYTES, type ObjectStore } from '../../shared/storage.js';

type Owner = { id: string };
type Video = typeof partVideos.$inferSelect;
const notFound = () => new AppError(404, 'NOT_FOUND', 'Resource not found');

/** Container formats browsers play natively, recognised by their first bytes (never by name or declared type). */
export function sniffVideo(head: Buffer): 'video/mp4' | 'video/webm' | null {
  if (head.length >= 12 && head.subarray(4, 8).toString('latin1') === 'ftyp') return 'video/mp4'; // MP4 / MOV (H.264)
  if (head.length >= 4 && head.readUInt32BE(0) === 0x1a45dfa3) return 'video/webm'; // EBML (WebM)
  return null;
}

/** WebVTT captions: plain text, size-capped; no markup beyond what <track> itself interprets. */
export function cleanCaptions(raw: string): string {
  const text = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!/^WEBVTT(?:[ \t].*)?(?:\n|$)/.test(text)) throw new AppError(422, 'INVALID_CAPTIONS', 'Captions must be a WebVTT (.vtt) file');
  return text;
}

export const videoView = (v: Video) => ({
  id: v.id,
  partKey: v.partKey,
  fileName: v.fileName,
  mimeType: v.mimeType,
  sizeBytes: v.sizeBytes,
  required: v.required,
  hasCaptions: !!v.captionsVtt,
  status: v.status as 'uploading' | 'ready',
  receivedBytes: v.receivedBytes,
});

/**
 * Teaching-part videos: chunked, resumable uploads into private object storage; authorized range streaming.
 * Kept apart from reference documents (RAG) and student answer attachments. Owner-scoped (404 otherwise).
 */
export function createVideosService(db: Db, store: ObjectStore, maxBytes: number) {
  async function ownLesson(owner: Owner, lessonId: string) {
    const [row] = await db
      .select({ lesson: courseLessons })
      .from(courseLessons)
      .innerJoin(courses, eq(courses.id, courseLessons.courseId))
      .where(and(eq(courseLessons.id, lessonId), canManage(owner.id)))
      .limit(1);
    if (!row) throw notFound();
    return row.lesson;
  }

  /** A ready video for playback: the course owner or a member; else 404. */
  async function playableVideo(user: Owner, videoId: string) {
    const [row] = await db
      .select({ video: partVideos })
      .from(partVideos)
      .innerJoin(courses, eq(courses.id, partVideos.courseId))
      .leftJoin(courseMembers, and(eq(courseMembers.courseId, courses.id), eq(courseMembers.userId, user.id)))
      .where(and(eq(partVideos.id, videoId), or(canTeach(user.id), isNotNull(courseMembers.userId))))
      .limit(1);
    if (!row) throw notFound();
    return row.video;
  }

  async function ownVideo(owner: Owner, videoId: string) {
    const [row] = await db
      .select({ video: partVideos })
      .from(partVideos)
      .innerJoin(courses, eq(courses.id, partVideos.courseId))
      .where(and(eq(partVideos.id, videoId), canManage(owner.id)))
      .limit(1);
    if (!row) throw notFound();
    return row.video;
  }

  const ready = (lessonId: string, partKey: string) =>
    db
      .select()
      .from(partVideos)
      .where(and(eq(partVideos.lessonId, lessonId), eq(partVideos.partKey, partKey), eq(partVideos.status, 'ready')))
      .orderBy(desc(partVideos.createdAt))
      .limit(1)
      .then((r) => r[0]);

  /** Removes rows and their stored objects (best effort for objects: a leftover object is unreachable, not exposed). */
  async function drop(rows: Video[]) {
    if (!rows.length) return;
    await db.delete(partVideos).where(inArray(partVideos.id, rows.map((r) => r.id)));
    await Promise.all(rows.map((r) => store.remove(r.storageKey).catch(() => {})));
  }

  return {
    storageStatus: () => store.status,

    /** The lesson's videos (ready ones, plus uploads in progress so they can be resumed). */
    async list(owner: Owner, lessonId: string) {
      const lesson = await ownLesson(owner, lessonId);
      const rows = await db.select().from(partVideos).where(eq(partVideos.lessonId, lesson.id)).orderBy(desc(partVideos.createdAt));
      return rows.map(videoView);
    },

    /** For lessons: the ready video of each part key. Callers have already authorized the lesson. */
    async forLesson(lessonId: string) {
      const rows = await db.select().from(partVideos).where(and(eq(partVideos.lessonId, lessonId), eq(partVideos.status, 'ready'))).orderBy(desc(partVideos.createdAt));
      const byKey = new Map<string, Video>();
      for (const r of rows) if (!byKey.has(r.partKey)) byKey.set(r.partKey, r);
      return byKey;
    },

    /** Starts an upload for a part (`keys` = the lesson's current part keys, from saved parts and the draft). */
    async begin(owner: Owner, lessonId: string, keys: ReadonlySet<string>, input: { partKey: string; fileName: string; sizeBytes: number; required?: boolean }) {
      const lesson = await ownLesson(owner, lessonId);
      if (!keys.has(input.partKey)) throw notFound();
      if (store.status !== 'ready') throw new AppError(503, 'STORAGE_NOT_CONFIGURED', 'Video storage is not configured on the server');
      if (input.sizeBytes > maxBytes) throw new AppError(413, 'VIDEO_TOO_LARGE', `Videos can be at most ${Math.round(maxBytes / 1024 / 1024)} MB`);
      const id = randomUUID();
      const storageKey = `${lesson.courseId}/${id}`;
      const current = await ready(lesson.id, input.partKey);
      const handle = await store.begin(storageKey, input.sizeBytes, 'application/octet-stream').catch(() => {
        throw new AppError(502, 'STORAGE_ERROR', 'The video could not be stored. Try again.');
      });
      const [row] = await db
        .insert(partVideos)
        .values({
          id,
          courseId: lesson.courseId,
          lessonId: lesson.id,
          partKey: input.partKey,
          storageKey,
          uploadHandle: handle,
          fileName: input.fileName,
          mimeType: 'application/octet-stream', // set from the file's first bytes
          sizeBytes: input.sizeBytes,
          // A replacement keeps the current setting.
          required: input.required ?? current?.required ?? false,
          captionsVtt: current?.captionsVtt ?? null,
          uploadedBy: owner.id,
        })
        .returning();
      if (!row) throw notFound();
      return { ...videoView(row), chunkBytes: CHUNK_BYTES };
    },

    /**
     * Appends one chunk at `offset` (must equal the bytes received so far, so a retried chunk is idempotent).
     * The first chunk must be a playable video. On the last chunk the video becomes the part's video and any
     * previous one (and its file) is removed.
     */
    async chunk(owner: Owner, videoId: string, offset: number, bytes: Buffer) {
      const v = await ownVideo(owner, videoId);
      if (v.status !== 'uploading' || !v.uploadHandle) throw new AppError(409, 'UPLOAD_FINISHED', 'This upload is already complete');
      // Retry of a chunk that already arrived: report progress instead of failing.
      if (offset < v.receivedBytes && offset + bytes.length <= v.receivedBytes) return videoView(v);
      if (offset !== v.receivedBytes) throw new AppError(409, 'UPLOAD_OFFSET', 'Resume the upload from the reported offset');
      const end = offset + bytes.length;
      if (end > v.sizeBytes || (end < v.sizeBytes && bytes.length !== CHUNK_BYTES) || !bytes.length) throw new AppError(422, 'UPLOAD_CHUNK', 'Unexpected chunk size');
      let mimeType = v.mimeType;
      if (offset === 0) {
        const kind = sniffVideo(bytes);
        if (!kind) {
          await drop([v]);
          throw new AppError(415, 'UNSUPPORTED_VIDEO', 'Upload an MP4 or WebM video');
        }
        mimeType = kind;
      }
      await store.append(v.uploadHandle, v.storageKey, offset, bytes).catch(() => {
        throw new AppError(502, 'STORAGE_ERROR', 'The chunk could not be stored. Retry it.');
      });
      const done = end === v.sizeBytes;
      if (done) await store.complete(v.uploadHandle, v.storageKey);
      const [next] = await db
        .update(partVideos)
        .set({ receivedBytes: end, mimeType, ...(done ? { status: 'ready', uploadHandle: null } : {}), updatedAt: new Date() })
        .where(and(eq(partVideos.id, v.id), eq(partVideos.receivedBytes, offset)))
        .returning();
      if (!next) throw new AppError(409, 'UPLOAD_OFFSET', 'Resume the upload from the reported offset');
      if (done) {
        const older = await db
          .select()
          .from(partVideos)
          .where(and(eq(partVideos.lessonId, v.lessonId), eq(partVideos.partKey, v.partKey), ne(partVideos.id, v.id)));
        await drop(older);
      }
      return videoView(next);
    },

    /** Upload progress (to resume after a failure) or the stored video's details. */
    async get(owner: Owner, videoId: string) {
      return videoView(await ownVideo(owner, videoId));
    },

    async update(owner: Owner, videoId: string, input: { required?: boolean }) {
      const v = await ownVideo(owner, videoId);
      const [next] = await db.update(partVideos).set({ ...input, updatedAt: new Date() }).where(eq(partVideos.id, v.id)).returning();
      if (!next) throw notFound();
      return videoView(next);
    },

    async setCaptions(owner: Owner, videoId: string, vtt: string | null) {
      const v = await ownVideo(owner, videoId);
      const [next] = await db.update(partVideos).set({ captionsVtt: vtt === null ? null : cleanCaptions(vtt), updatedAt: new Date() }).where(eq(partVideos.id, v.id)).returning();
      if (!next) throw notFound();
      return videoView(next);
    },

    async remove(owner: Owner, videoId: string) {
      await drop([await ownVideo(owner, videoId)]);
    },

    /** Authorized range read for <video> (seeking). */
    async stream(owner: Owner, videoId: string, range: { start: number; end?: number } | undefined) {
      const v = await playableVideo(owner, videoId);
      if (v.status !== 'ready') throw notFound();
      if (range && range.start >= v.sizeBytes) throw new AppError(416, 'RANGE_NOT_SATISFIABLE', 'Requested range is outside the video');
      const out = await store.read(v.storageKey, range && { start: range.start, end: Math.min(range.end ?? v.sizeBytes - 1, v.sizeBytes - 1) }).catch(() => {
        throw new AppError(502, 'STORAGE_ERROR', 'The video could not be loaded');
      });
      return { ...out, mimeType: v.mimeType };
    },

    async captions(owner: Owner, videoId: string) {
      const v = await playableVideo(owner, videoId);
      if (!v.captionsVtt) throw notFound();
      return v.captionsVtt;
    },

    /** After parts are replaced or deleted: videos whose part no longer exists go too (with their files). */
    async removeOrphans(lessonId: string, keepKeys: readonly string[]) {
      const rows = await db
        .select()
        .from(partVideos)
        .where(and(eq(partVideos.lessonId, lessonId), keepKeys.length ? notInArray(partVideos.partKey, [...keepKeys]) : undefined));
      await drop(rows);
    },

    /** Before a lesson or course is deleted (rows cascade; this removes the stored files). */
    async removeFiles(where: { lessonId?: string; courseId?: string }) {
      const rows = await db
        .select()
        .from(partVideos)
        .where(where.lessonId ? eq(partVideos.lessonId, where.lessonId) : eq(partVideos.courseId, where.courseId ?? ''));
      await Promise.all(rows.map((r) => store.remove(r.storageKey).catch(() => {})));
    },
  };
}
export type VideosService = ReturnType<typeof createVideosService>;
