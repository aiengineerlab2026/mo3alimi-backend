import { createHash } from 'node:crypto';
import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { courseDocuments, courseImages } from '../../db/schema.js';
import { AppError } from '../../shared/http/errors.js';
import type { BlobStore } from '../../shared/r2.js';

/**
 * Object keys in the courses bucket, always server-built: `<course uuid>/<logo|banner>/<sha256>.<kind>` for course
 * images, `<course uuid>/documents/<document uuid>.<kind>` for lesson files (teacher uploads and AI part pictures).
 */
export const COURSE_IMAGE_KEY = /^[0-9a-f-]{36}\/((logo|banner)\/[0-9a-f]{64}\.(png|jpeg|webp)|documents\/[0-9a-f-]{36}\.(pdf|png|jpeg|webp|gif))$/;
type Slot = 'logo' | 'banner';
// With R2 configured, files always go to the bucket: a failed upload is an error, never a silent database copy.
const storageDown = () => new AppError(503, 'STORAGE_UNAVAILABLE', 'Files cannot be saved right now. Try again shortly.');
type Row = { courseId: string; slot: string; kind: string; content: Buffer | null; storageKey: string | null };

/**
 * Course logos and banners live only in the R2 courses bucket (the row keeps only the key); saving one fails without
 * R2. Lesson files fall back to the database when R2 is not configured.
 */
export function courseImageFiles(db: Db, blobs: BlobStore, publicBase = '') {
  const keyOf = (courseId: string, slot: string, kind: string, bytes: Buffer) => `${courseId}/${slot}/${createHash('sha256').update(bytes).digest('hex')}.${kind}`;
  const inStore = () => blobs.status === 'ready';

  return {
    /** Stores the slot's image (replacing the old one). `onlyIfMissing`: keep an image saved meanwhile. */
    async save(courseId: string, slot: Slot, img: { kind: string; bytes: Buffer }, source: 'upload' | 'ai', onlyIfMissing = false) {
      const now = new Date();
      const [old] = await db.select({ key: courseImages.storageKey }).from(courseImages).where(and(eq(courseImages.courseId, courseId), eq(courseImages.slot, slot))).limit(1);
      if (old && onlyIfMissing) return null;
      // Uploaded or AI-drawn, a logo/banner is only ever stored in the R2 courses bucket: no bucket, no save.
      if (!inStore()) throw storageDown();
      const storageKey = keyOf(courseId, slot, img.kind, img.bytes);
      await blobs.put(storageKey, img.bytes, `image/${img.kind}`).catch(() => {
        throw storageDown();
      });
      const values = { kind: img.kind, source, content: null, storageKey, updatedAt: now };
      await db
        .insert(courseImages)
        .values({ courseId, slot, ...values })
        .onConflictDoUpdate({ target: [courseImages.courseId, courseImages.slot], set: values });
      if (old?.key && old.key !== storageKey) await blobs.remove(old.key).catch(() => {}); // ponytail: a failed delete leaves an orphan object
      return { at: now, key: storageKey };
    },

    /**
     * Direct link to a bucket object (the browser loads it from R2), or null when it has none. Logos and banners use
     * the bucket's public address when set (course branding, content-addressed keys); lesson files always get a
     * short-lived signed link.
     */
    url(key: string | null | undefined) {
      if (!key) return null;
      if (publicBase && /^[0-9a-f-]{36}\/(logo|banner)\//.test(key) && COURSE_IMAGE_KEY.test(key)) return `${publicBase}/${key}`;
      return blobs.url?.(key) ?? null;
    },

    async read(row: Pick<Row, 'content' | 'storageKey'>) {
      return row.storageKey ? blobs.get(row.storageKey) : row.content;
    },

    /** Puts a lesson file in the bucket; null (bytes stay in the database) only when R2 is not configured. */
    async putDocument(courseId: string, documentId: string, kind: string, bytes: Buffer) {
      if (!inStore()) return null;
      const key = `${courseId}/documents/${documentId}.${kind}`;
      await blobs.put(key, bytes, kind === 'pdf' ? 'application/pdf' : `image/${kind}`).catch(() => {
        throw storageDown();
      });
      return key;
    },

    async removeKey(key: string | null) {
      if (key) await blobs.remove(key).catch(() => {}); // ponytail: a failed delete leaves an orphan object
    },

    /** For course duplication: the copy gets its own objects, so deleting either course never breaks the other. */
    async copy(fromCourseId: string, toCourseId: string) {
      const rows = await db.select().from(courseImages).where(eq(courseImages.courseId, fromCourseId));
      for (const r of rows) {
        const bytes = await this.read(r);
        if (bytes) await this.save(toCourseId, r.slot as Slot, { kind: r.kind, bytes }, r.source as 'upload' | 'ai');
      }
    },

    /** Before a course is deleted (its rows cascade): remove its objects. */
    async removeCourse(courseId: string) {
      const rows = await db.select({ key: courseImages.storageKey }).from(courseImages).where(and(eq(courseImages.courseId, courseId), isNotNull(courseImages.storageKey)));
      const docs = await db.select({ key: courseDocuments.storageKey }).from(courseDocuments).where(and(eq(courseDocuments.courseId, courseId), isNotNull(courseDocuments.storageKey)));
      for (const r of [...rows, ...docs]) await this.removeKey(r.key);
    },

    /** One-off: moves course images and kept lesson files still held in the database into the bucket. Returns how many moved. */
    async moveToStore() {
      if (!inStore()) throw new Error('R2 is not configured');
      const rows = await db.select().from(courseImages).where(isNull(courseImages.storageKey));
      for (const r of rows) {
        if (!r.content) continue;
        const storageKey = keyOf(r.courseId, r.slot, r.kind, r.content);
        await blobs.put(storageKey, r.content, `image/${r.kind}`);
        await db.update(courseImages).set({ storageKey, content: null }).where(and(eq(courseImages.courseId, r.courseId), eq(courseImages.slot, r.slot), isNull(courseImages.storageKey)));
      }
      // Only ready files: one still processing is read from the database by its extraction job.
      const docs = await db
        .select({ id: courseDocuments.id, courseId: courseDocuments.courseId, kind: courseDocuments.kind, content: courseDocuments.content })
        .from(courseDocuments)
        .where(and(isNull(courseDocuments.storageKey), isNotNull(courseDocuments.content), eq(courseDocuments.status, 'ready')));
      for (const d of docs) {
        const storageKey = `${d.courseId}/documents/${d.id}.${d.kind}`;
        await blobs.put(storageKey, d.content as Buffer, d.kind === 'pdf' ? 'application/pdf' : `image/${d.kind}`);
        await db.update(courseDocuments).set({ storageKey, content: null }).where(and(eq(courseDocuments.id, d.id), isNull(courseDocuments.storageKey)));
      }
      return rows.length + docs.length;
    },
  };
}
export type CourseImageFiles = ReturnType<typeof courseImageFiles>;
