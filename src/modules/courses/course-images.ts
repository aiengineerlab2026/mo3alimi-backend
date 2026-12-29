import { createHash } from 'node:crypto';
import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { courseImages } from '../../db/schema.js';
import type { BlobStore } from '../../shared/r2.js';

/** Object keys for course images: `<course uuid>/<logo|banner>/<sha256>.<kind>`, always server-built. */
export const COURSE_IMAGE_KEY = /^[0-9a-f-]{36}\/(logo|banner)\/[0-9a-f]{64}\.(png|jpeg|webp)$/;
type Slot = 'logo' | 'banner';
type Row = { courseId: string; slot: string; kind: string; content: Buffer | null; storageKey: string | null };

/**
 * Course logos and banners live in the R2 bucket (the row keeps only the key); without R2 credentials they stay in
 * the database, as before. The backend authorizes every read; the bucket is private.
 */
export function courseImageFiles(db: Db, blobs: BlobStore) {
  const keyOf = (courseId: string, slot: string, kind: string, bytes: Buffer) => `${courseId}/${slot}/${createHash('sha256').update(bytes).digest('hex')}.${kind}`;
  const inStore = () => blobs.status === 'ready';

  return {
    /** Stores the slot's image (replacing the old one). `onlyIfMissing`: keep an image saved meanwhile. */
    async save(courseId: string, slot: Slot, img: { kind: string; bytes: Buffer }, source: 'upload' | 'ai', onlyIfMissing = false) {
      const now = new Date();
      const [old] = await db.select({ key: courseImages.storageKey }).from(courseImages).where(and(eq(courseImages.courseId, courseId), eq(courseImages.slot, slot))).limit(1);
      if (old && onlyIfMissing) return null;
      let storageKey = inStore() ? keyOf(courseId, slot, img.kind, img.bytes) : null;
      // ponytail: a bucket error keeps the image in the database instead of failing the upload; `npm run images:to-r2` moves it later.
      if (storageKey) await blobs.put(storageKey, img.bytes, `image/${img.kind}`).catch(() => (storageKey = null));
      const values = { kind: img.kind, source, content: storageKey ? null : img.bytes, storageKey, updatedAt: now };
      await db
        .insert(courseImages)
        .values({ courseId, slot, ...values })
        .onConflictDoUpdate({ target: [courseImages.courseId, courseImages.slot], set: values });
      if (old?.key && old.key !== storageKey) await blobs.remove(old.key).catch(() => {}); // ponytail: a failed delete leaves an orphan object
      return now;
    },

    async read(row: Pick<Row, 'content' | 'storageKey'>) {
      return row.storageKey ? blobs.get(row.storageKey) : row.content;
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
      for (const r of rows) if (r.key) await blobs.remove(r.key).catch(() => {});
    },

    /** One-off: moves images still held in the database into the bucket. Returns how many moved. */
    async moveToStore() {
      if (!inStore()) throw new Error('R2 is not configured');
      const rows = await db.select().from(courseImages).where(isNull(courseImages.storageKey));
      for (const r of rows) {
        if (!r.content) continue;
        const storageKey = keyOf(r.courseId, r.slot, r.kind, r.content);
        await blobs.put(storageKey, r.content, `image/${r.kind}`);
        await db.update(courseImages).set({ storageKey, content: null }).where(and(eq(courseImages.courseId, r.courseId), eq(courseImages.slot, r.slot), isNull(courseImages.storageKey)));
      }
      return rows.length;
    },
  };
}
export type CourseImageFiles = ReturnType<typeof courseImageFiles>;
