import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { notifications } from '../db/schema.js';

export type NotificationKind = 'exercise_assigned' | 'course_invite' | 'message' | 'organization_invite' | 'course_assigned' | 'class_invite' | 'exam_published';
type Entry = { userId: string; kind: NotificationKind; targetId: string; text: string };

/** Adds in-app notifications. `collapse`: skip users who still have an unread one for the same target (chat threads). */
/** Marks the user's notifications about `targetId` read (they opened it). */
export async function markSeen(db: Db, userId: string, targetId: string) {
  await db.update(notifications).set({ readAt: new Date() }).where(and(eq(notifications.userId, userId), eq(notifications.targetId, targetId), isNull(notifications.readAt)));
}

export async function notify(db: Db, entries: Entry[], opts: { collapse?: boolean } = {}) {
  let rows = entries;
  if (opts.collapse) {
    const fresh: Entry[] = [];
    for (const e of entries) {
      const [open] = await db
        .select({ id: notifications.id })
        .from(notifications)
        .where(and(eq(notifications.userId, e.userId), eq(notifications.kind, e.kind), eq(notifications.targetId, e.targetId), isNull(notifications.readAt)))
        .limit(1);
      if (!open) fresh.push(e);
    }
    rows = fresh;
  }
  if (rows.length) await db.insert(notifications).values(rows.map((e) => ({ ...e, text: e.text.slice(0, 200) })));
}
