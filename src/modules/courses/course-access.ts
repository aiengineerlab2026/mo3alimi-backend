import { and, eq, or, sql, type SQL } from 'drizzle-orm';
import { courses, courseStaff, users } from '../../db/schema.js';
import type { Role } from '../../shared/http/access.js';

/**
 * Who may do what with a course, as SQL conditions on `courses` (so scoping happens in the query, never in memory).
 * - owner: created it (a teacher, an organization, or an admin).
 * - editor: a teacher the owning organization assigned with editing rights: settings and content.
 * - teacher: a teacher the owning organization assigned to teach it: learners, invites, exercises, messages, previews.
 */
const staff = (userId: string, editorOnly: boolean) =>
  sql`exists (select 1 from ${courseStaff} where ${courseStaff.courseId} = ${courses.id} and ${courseStaff.userId} = ${userId}${editorOnly ? sql` and ${courseStaff.role} = 'editor'` : sql``})`;

/** Owner or editor: may change settings and content. */
export const canManage = (userId: string): SQL => or(eq(courses.ownerId, userId), staff(userId, true)) as SQL;
/** Owner, editor or assigned teacher: may teach the course. */
export const canTeach = (userId: string): SQL => or(eq(courses.ownerId, userId), staff(userId, false)) as SQL;

/** The caller's standing on a course row (for views): owner, editor, teacher, or null. */
export const accessOf = (userId: string) =>
  sql<'owner' | 'editor' | 'teacher' | null>`case when ${courses.ownerId} = ${userId} then 'owner' else (select ${courseStaff.role} from ${courseStaff} where ${courseStaff.courseId} = ${courses.id} and ${courseStaff.userId} = ${userId}) end`;

/** Public and published: listed in Explore (or the library) and joinable without an invite. */
const listed = and(eq(courses.visibility, 'public'), eq(courses.status, 'published')) as SQL;

const adminOwned = sql`exists (select 1 from ${users} where ${users.id} = ${courses.ownerId} and ${users.role} = 'admin')`;

/** An organization reading a published admin course (the library): view and preview only, never edit or join. */
export const inLibrary = (userId: string): SQL =>
  sql`(${courses.status} = 'published' and ${adminOwned} and exists (select 1 from ${users} where ${users.id} = ${userId} and ${users.role} = 'organization'))`;

/**
 * Courses this role may discover. Published admin courses form the library organizations see and clone (whatever their
 * visibility); others never see admin courses. Unpublished courses are reachable only by staff, members and invitees.
 */
export const discoverable = (role: Role): SQL =>
  role === 'organization'
    ? (or(listed, and(eq(courses.status, 'published'), adminOwned)) as SQL)
    : role === 'admin'
      ? listed
      : (and(listed, sql`not ${adminOwned}`) as SQL);
