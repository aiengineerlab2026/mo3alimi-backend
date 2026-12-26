import { canTeach } from '../courses/course-access.js';
import { and, asc, desc, eq, inArray, or, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { courseMembers, courses, courseStaff, directMessages, directThreads, users } from '../../db/schema.js';
import { AppError, must } from '../../shared/http/errors.js';
import { markSeen, notify } from '../../shared/notify.js';

type User = { id: string };
type Thread = typeof directThreads.$inferSelect;
const notFound = () => new AppError(404, 'NOT_FOUND', 'Resource not found');
const MAX_MESSAGES = 200;

/**
 * One-to-one messages between a course owner (teacher) and a learner who joined one of their courses. The pair must
 * still share a course to write; otherwise the thread stays readable but closed. Messages are kept (not deletable by
 * either side) so conversations with minors can be reviewed if needed.
 */
export function createMessagesService(db: Db) {
  /** Whether `teacherId` owns or teaches (organization-assigned) a course that `studentId` joined. */
  async function connected(teacherId: string, studentId: string) {
    const [row] = await db
      .select({ id: courses.id })
      .from(courses)
      .innerJoin(courseMembers, eq(courseMembers.courseId, courses.id))
      .where(and(canTeach(teacherId), eq(courseMembers.userId, studentId)))
      .limit(1);
    return !!row;
  }

  async function ownThread(user: User, id: string) {
    const [t] = await db.select().from(directThreads).where(and(eq(directThreads.id, id), or(eq(directThreads.teacherId, user.id), eq(directThreads.studentId, user.id)))).limit(1);
    if (!t) throw notFound();
    return t;
  }

  async function threadViews(user: User, rows: Thread[]) {
    if (!rows.length) return [];
    const otherIds = rows.map((t) => (t.teacherId === user.id ? t.studentId : t.teacherId));
    const people = await db.select({ id: users.id, displayName: users.displayName, role: users.role }).from(users).where(inArray(users.id, otherIds));
    const last = await db
      .selectDistinctOn([directMessages.threadId], { threadId: directMessages.threadId, body: directMessages.body, senderId: directMessages.senderId, createdAt: directMessages.createdAt })
      .from(directMessages)
      .where(inArray(directMessages.threadId, rows.map((t) => t.id)))
      .orderBy(directMessages.threadId, desc(directMessages.createdAt));
    return rows.map((t) => {
      const asTeacher = t.teacherId === user.id;
      const other = people.find((p) => p.id === (asTeacher ? t.studentId : t.teacherId));
      const l = last.find((x) => x.threadId === t.id);
      const readAt = asTeacher ? t.teacherReadAt : t.studentReadAt;
      return {
        id: t.id,
        other: { id: other?.id ?? '', displayName: other?.displayName ?? '', role: other?.role ?? 'student' },
        asTeacher,
        lastMessage: l ? { body: l.body.slice(0, 140), mine: l.senderId === user.id, createdAt: l.createdAt } : null,
        unread: !!l && l.senderId !== user.id && (!readAt || readAt < l.createdAt),
        updatedAt: t.lastMessageAt,
      };
    });
  }

  return {
    async threads(user: User) {
      const rows = await db
        .select()
        .from(directThreads)
        .where(or(eq(directThreads.teacherId, user.id), eq(directThreads.studentId, user.id)))
        .orderBy(desc(directThreads.lastMessageAt))
        .limit(100);
      return { items: await threadViews(user, rows) };
    },

    /** People the caller can message: learners of their courses, and owners of courses they joined. */
    async contacts(user: User) {
      const learners = await db
        .selectDistinct({ id: users.id, displayName: users.displayName, role: users.role, courseTitle: courses.title })
        .from(courseMembers)
        .innerJoin(courses, eq(courses.id, courseMembers.courseId))
        .innerJoin(users, eq(users.id, courseMembers.userId))
        .where(and(canTeach(user.id), eq(users.disabled, false)))
        .orderBy(asc(users.displayName))
        .limit(500);
      const teachers = await db
        .selectDistinct({ id: users.id, displayName: users.displayName, role: users.role, courseTitle: courses.title })
        .from(courseMembers)
        .innerJoin(courses, eq(courses.id, courseMembers.courseId))
        // The owner and the teachers its organization assigned.
        .innerJoin(users, or(eq(users.id, courses.ownerId), sql`exists (select 1 from ${courseStaff} where ${courseStaff.courseId} = ${courses.id} and ${courseStaff.userId} = ${users.id})`))
        .where(and(eq(courseMembers.userId, user.id), eq(users.disabled, false)))
        .orderBy(asc(users.displayName))
        .limit(200);
      const merge = (rows: typeof learners) => {
        const byId = new Map<string, { id: string; displayName: string; role: 'admin' | 'teacher' | 'student' | 'organization'; courses: string[] }>();
        for (const r of rows) {
          const c = byId.get(r.id) ?? { id: r.id, displayName: r.displayName, role: r.role, courses: [] };
          c.courses.push(r.courseTitle);
          byId.set(r.id, c);
        }
        return [...byId.values()];
      };
      return { learners: merge(learners), teachers: merge(teachers) };
    },

    /** Opens (or returns) the thread with someone the caller shares a course with; anyone else is a 404. */
    async open(user: User, otherId: string) {
      const pair = (await connected(user.id, otherId)) ? { teacherId: user.id, studentId: otherId } : (await connected(otherId, user.id)) ? { teacherId: otherId, studentId: user.id } : null;
      if (!pair || otherId === user.id) throw notFound();
      const now = new Date();
      await db.insert(directThreads).values({ ...pair, teacherReadAt: now, studentReadAt: now }).onConflictDoNothing();
      const [t] = await db.select().from(directThreads).where(and(eq(directThreads.teacherId, pair.teacherId), eq(directThreads.studentId, pair.studentId))).limit(1);
      return must((await threadViews(user, [must(t)]))[0]);
    },

    /** The thread's latest messages (oldest first); reading marks it read for the caller. */
    async read(user: User, threadId: string) {
      const t = await ownThread(user, threadId);
      const rows = await db.select().from(directMessages).where(eq(directMessages.threadId, t.id)).orderBy(desc(directMessages.createdAt)).limit(MAX_MESSAGES);
      await db
        .update(directThreads)
        .set(t.teacherId === user.id ? { teacherReadAt: new Date() } : { studentReadAt: new Date() })
        .where(eq(directThreads.id, t.id));
      await markSeen(db, user.id, t.id);
      return {
        thread: must((await threadViews(user, [t]))[0]),
        canWrite: await connected(t.teacherId, t.studentId),
        messages: rows.reverse().map((m) => ({ id: m.id, body: m.body, mine: m.senderId === user.id, createdAt: m.createdAt })),
      };
    },

    async send(user: User, threadId: string, body: string) {
      const t = await ownThread(user, threadId);
      if (!(await connected(t.teacherId, t.studentId))) throw new AppError(409, 'NOT_CONNECTED', 'You no longer share a course with this person');
      const now = new Date();
      await db.insert(directMessages).values({ threadId: t.id, senderId: user.id, body });
      const mineAsTeacher = t.teacherId === user.id;
      await db
        .update(directThreads)
        .set({ lastMessageAt: now, ...(mineAsTeacher ? { teacherReadAt: now } : { studentReadAt: now }) })
        .where(eq(directThreads.id, t.id));
      const [me] = await db.select({ displayName: users.displayName }).from(users).where(eq(users.id, user.id)).limit(1);
      await notify(db, [{ userId: mineAsTeacher ? t.studentId : t.teacherId, kind: 'message', targetId: t.id, text: me?.displayName ?? '' }], { collapse: true });
      return this.read(user, t.id);
    },
  };
}
export type MessagesService = ReturnType<typeof createMessagesService>;
