import { randomBytes } from 'node:crypto';
import { and, asc, eq, ilike, inArray, notExists, or, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { classCourses, classes, classStudents, courseMembers, courses, courseStaff, notifications, organizationTeachers, users } from '../../db/schema.js';
import { audit } from '../../shared/audit.js';
import { AppError, must } from '../../shared/http/errors.js';
import { notify } from '../../shared/notify.js';
import { hashPassword } from '../auth/password.js';

type User = { id: string };
type StaffRole = 'teacher' | 'editor';
const notFound = () => new AppError(404, 'NOT_FOUND', 'Resource not found');

/**
 * Organization accounts and their teachers. An organization links an existing teacher by request (the teacher accepts) or creates
 * the teacher's account (linked at once). It assigns its own courses to active linked teachers, as `teacher`
 * (teaches) or `editor` (also edits settings and content). Unlinking removes those assignments. Every change that
 * grants or removes access is audited.
 */
export function createOrganizationsService(db: Db) {
  async function linkOf(organizationId: string, teacherId: string) {
    const [l] = await db.select().from(organizationTeachers).where(and(eq(organizationTeachers.organizationId, organizationId), eq(organizationTeachers.teacherId, teacherId))).limit(1);
    return l ?? null;
  }

  /** Drops the teacher from every course of this organization. */
  const dropStaff = (organizationId: string, teacherId: string) =>
    db.delete(courseStaff).where(and(eq(courseStaff.userId, teacherId), inArray(courseStaff.courseId, db.select({ id: courses.id }).from(courses).where(eq(courses.ownerId, organizationId)))));

  async function teachers(organization: User) {
    const rows = await db
      .select({ id: users.id, username: users.username, email: users.email, displayName: users.displayName, disabled: users.disabled, status: organizationTeachers.status, linkedAt: organizationTeachers.createdAt })
      .from(organizationTeachers)
      .innerJoin(users, eq(users.id, organizationTeachers.teacherId))
      .where(eq(organizationTeachers.organizationId, organization.id))
      .orderBy(asc(users.displayName))
      .limit(500);
    const assigned = rows.length
      ? await db
          .select({ userId: courseStaff.userId, courseId: courses.id, title: courses.title, role: courseStaff.role })
          .from(courseStaff)
          .innerJoin(courses, eq(courses.id, courseStaff.courseId))
          .where(and(eq(courses.ownerId, organization.id), inArray(courseStaff.userId, rows.map((r) => r.id))))
          .orderBy(asc(courses.title))
      : [];
    // Email only for linked teachers: a request can go to any teacher found in the directory.
    return { teachers: rows.map((r) => ({ ...r, email: r.status === 'active' ? r.email : null, courses: assigned.filter((a) => a.userId === r.id).map((a) => ({ id: a.courseId, title: a.title, role: a.role })) })) };
  }

  /** The organization's own course (staff are managed by the owning organization only). */
  async function organizationCourse(organization: User, courseId: string) {
    const [c] = await db.select().from(courses).where(and(eq(courses.id, courseId), eq(courses.ownerId, organization.id))).limit(1);
    if (!c) throw notFound();
    return c;
  }

  async function staff(organization: User, courseId: string) {
    const c = await organizationCourse(organization, courseId);
    const rows = await db
      .select({ userId: courseStaff.userId, displayName: users.displayName, role: courseStaff.role })
      .from(courseStaff)
      .innerJoin(users, eq(users.id, courseStaff.userId))
      .where(eq(courseStaff.courseId, c.id))
      .orderBy(asc(users.displayName));
    const available = await db
      .select({ id: users.id, displayName: users.displayName })
      .from(organizationTeachers)
      .innerJoin(users, eq(users.id, organizationTeachers.teacherId))
      .where(and(eq(organizationTeachers.organizationId, organization.id), eq(organizationTeachers.status, 'active'), eq(users.disabled, false)))
      .orderBy(asc(users.displayName))
      .limit(500);
    return { staff: rows, available: available.filter((a) => !rows.some((r) => r.userId === a.id)) };
  }

  /* ───── classes ───── */

  type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

  /**
   * Course access from classes, recomputed for one organization: every active student of a class gets a membership
   * (tagged with the class) in each course assigned to it; class-made memberships no class covers any more go.
   * Memberships a student made directly (class_id null) are never touched.
   */
  async function syncClassAccess(tx: Tx | Db, organizationId: string) {
    await tx.execute(sql`
      insert into ${courseMembers} (course_id, user_id, class_id)
      select cc.course_id, cs.student_id, (array_agg(c.id order by c.created_at))[1]
      from ${classes} c
      join ${classCourses} cc on cc.class_id = c.id
      join ${classStudents} cs on cs.class_id = c.id and cs.status = 'active'
      where c.organization_id = ${organizationId}
      group by cc.course_id, cs.student_id
      on conflict do nothing`);
    await tx.execute(sql`
      delete from ${courseMembers} m
      using ${classes} c
      where m.class_id = c.id and c.organization_id = ${organizationId}
        and not exists (
          select 1 from ${classCourses} cc
          join ${classStudents} cs on cs.class_id = cc.class_id and cs.status = 'active'
          join ${classes} c2 on c2.id = cc.class_id and c2.organization_id = ${organizationId}
          where cc.course_id = m.course_id and cs.student_id = m.user_id)`);
  }

  /** The organization's own class, or 404. */
  async function ownClass(organization: User, classId: string) {
    const [c] = await db.select().from(classes).where(and(eq(classes.id, classId), eq(classes.organizationId, organization.id))).limit(1);
    if (!c) throw notFound();
    return c;
  }

  async function classList(organization: User) {
    const rows = await db.select({ id: classes.id, name: classes.name, createdAt: classes.createdAt }).from(classes).where(eq(classes.organizationId, organization.id)).orderBy(asc(classes.name)).limit(200);
    const ids = rows.map((r) => r.id);
    const [students, assigned] = ids.length
      ? await Promise.all([
          db
            .select({ classId: classStudents.classId, id: users.id, username: users.username, email: users.email, displayName: users.displayName, status: classStudents.status })
            .from(classStudents)
            .innerJoin(users, eq(users.id, classStudents.studentId))
            .where(inArray(classStudents.classId, ids))
            .orderBy(asc(users.displayName)),
          db
            .select({ classId: classCourses.classId, id: courses.id, title: courses.title })
            .from(classCourses)
            .innerJoin(courses, eq(courses.id, classCourses.courseId))
            .where(inArray(classCourses.classId, ids))
            .orderBy(asc(courses.title)),
        ])
      : [[], []];
    // Courses the organization can assign: its own.
    const available = await db.select({ id: courses.id, title: courses.title }).from(courses).where(eq(courses.ownerId, organization.id)).orderBy(asc(courses.title)).limit(500);
    return {
      classes: rows.map((r) => ({
        ...r,
        // A student's email only once they accepted (a request can be sent to any student found by search).
        students: students.filter((s) => s.classId === r.id).map((s) => ({ id: s.id, username: s.username, email: s.status === 'active' ? s.email : null, displayName: s.displayName, status: s.status })),
        courses: assigned.filter((a) => a.classId === r.id).map((a) => ({ id: a.id, title: a.title })),
      })),
      courses: available,
    };
  }

  /**
   * Students already connected to this organization: in one of its classes (any status) or a member of one of its
   * courses, with the names of their classes here. Never the platform's other students (minors): those are added by
   * exact username or email only.
   */
  async function students(organization: User, q = '') {
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const known = sql`(
      select cs.student_id as id from ${classStudents} cs join ${classes} c on c.id = cs.class_id where c.organization_id = ${organization.id}
      union
      select m.user_id from ${courseMembers} m join ${courses} co on co.id = m.course_id where co.owner_id = ${organization.id}
    )`;
    const rows = await db
      .select({ id: users.id, username: users.username, displayName: users.displayName })
      .from(users)
      .where(and(eq(users.role, 'student'), eq(users.disabled, false), sql`${users.id} in ${known}`, q ? or(ilike(users.displayName, like), ilike(users.username, like)) : undefined))
      .orderBy(asc(users.displayName))
      .limit(500);
    const memberships = rows.length
      ? await db
          .select({ studentId: classStudents.studentId, classId: classes.id, className: classes.name, status: classStudents.status })
          .from(classStudents)
          .innerJoin(classes, eq(classes.id, classStudents.classId))
          .where(and(eq(classes.organizationId, organization.id), inArray(classStudents.studentId, rows.map((r) => r.id))))
          .orderBy(asc(classes.name))
      : [];
    return {
      items: rows.map((r) => ({ ...r, classes: memberships.filter((m) => m.studentId === r.id).map((m) => ({ id: m.classId, name: m.className, status: m.status })) })),
    };
  }

  return {
    teachers,
    classList,
    students,

    async createClass(organization: User, name: string, ip?: string) {
      const [c] = await db.insert(classes).values({ organizationId: organization.id, name }).onConflictDoNothing().returning({ id: classes.id });
      if (!c) throw new AppError(409, 'CLASS_EXISTS', 'A class with this name already exists');
      await audit(db, { actorId: organization.id, action: 'organization.class_created', targetType: 'class', targetId: c.id, ...(ip ? { ip } : {}) });
      return classList(organization);
    },

    async renameClass(organization: User, classId: string, name: string) {
      const c = await ownClass(organization, classId);
      const [ok] = await db
        .update(classes)
        .set({ name })
        .where(and(eq(classes.id, c.id), notExists(db.select({ one: sql`1` }).from(classes).where(and(eq(classes.organizationId, organization.id), eq(classes.name, name))))))
        .returning({ id: classes.id });
      if (!ok && c.name !== name) throw new AppError(409, 'CLASS_EXISTS', 'A class with this name already exists');
      return classList(organization);
    },

    /** Deletes the class; course access it granted goes (unless another class still grants it). */
    async deleteClass(organization: User, classId: string, ip?: string) {
      const c = await ownClass(organization, classId);
      await db.transaction(async (tx) => {
        await tx.delete(notifications).where(and(eq(notifications.kind, 'class_invite'), eq(notifications.targetId, c.id)));
        await tx.delete(classes).where(eq(classes.id, c.id));
        await syncClassAccess(tx, organization.id);
      });
      await audit(db, { actorId: organization.id, action: 'organization.class_deleted', targetType: 'class', targetId: c.id, ...(ip ? { ip } : {}) });
      return classList(organization);
    },

    /** Asks an existing student (by exact username or email: there is no student directory) to join the class. */
    async addStudent(organization: User & { displayName: string }, classId: string, identifier: string, ip?: string) {
      const c = await ownClass(organization, classId);
      const id = identifier.trim().toLowerCase();
      const [s] = await db
        .select({ id: users.id })
        .from(users)
        .where(and(or(eq(users.username, id), eq(users.email, id)), eq(users.role, 'student'), eq(users.disabled, false)))
        .limit(1);
      if (!s) throw new AppError(404, 'STUDENT_NOT_FOUND', 'No student account matches');
      const inserted = await db.insert(classStudents).values({ classId: c.id, studentId: s.id, status: 'pending' }).onConflictDoNothing().returning();
      if (!inserted.length) throw new AppError(409, 'ALREADY_IN_CLASS', 'This student is already in the class or invited');
      await notify(db, [{ userId: s.id, kind: 'class_invite', targetId: c.id, text: `${organization.displayName} · ${c.name}` }]);
      await audit(db, { actorId: organization.id, action: 'organization.student_invited', targetType: 'user', targetId: s.id, metadata: { classId: c.id }, ...(ip ? { ip } : {}) });
      return classList(organization);
    },

    /**
     * Students the organization can invite to this class: active student accounts not already in it, name and
     * username only (never email). Own students first, then others; optional name/username filter. Capped so it
     * can't dump the user table. Each pick is only a request the student must accept.
     */
    async studentDirectory(organization: User, classId: string, q: string) {
      const c = await ownClass(organization, classId);
      const term = q.trim();
      const like = `%${term.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
      const connected = sql<boolean>`${users.id} in (
        select cs.student_id from ${classStudents} cs join ${classes} cl on cl.id = cs.class_id where cl.organization_id = ${organization.id}
        union
        select m.user_id from ${courseMembers} m join ${courses} co on co.id = m.course_id where co.owner_id = ${organization.id}
      )`;
      const items = await db
        .select({ id: users.id, username: users.username, displayName: users.displayName, connected })
        .from(users)
        .where(
          and(
            eq(users.role, 'student'),
            eq(users.disabled, false),
            notExists(db.select({ one: sql`1` }).from(classStudents).where(and(eq(classStudents.classId, c.id), eq(classStudents.studentId, users.id)))),
            term ? or(ilike(users.displayName, like), ilike(users.username, like)) : undefined,
          ),
        )
        .orderBy(sql`${connected} desc`, asc(users.displayName))
        .limit(50);
      return { items };
    },

    /** Requests several students (by id) to join the class at once; ones already in it or invited are skipped. */
    async addStudents(organization: User & { displayName: string }, classId: string, studentIds: string[], ip?: string) {
      const c = await ownClass(organization, classId);
      const found = await db
        .select({ id: users.id })
        .from(users)
        .where(and(inArray(users.id, studentIds), eq(users.role, 'student'), eq(users.disabled, false)));
      if (!found.length) throw new AppError(404, 'STUDENT_NOT_FOUND', 'No student account matches');
      const inserted = await db
        .insert(classStudents)
        .values(found.map((s) => ({ classId: c.id, studentId: s.id, status: 'pending' as const })))
        .onConflictDoNothing()
        .returning({ id: classStudents.studentId });
      if (!inserted.length) throw new AppError(409, 'ALREADY_IN_CLASS', 'These students are already in the class or invited');
      await notify(db, inserted.map((s) => ({ userId: s.id, kind: 'class_invite' as const, targetId: c.id, text: `${organization.displayName} · ${c.name}` })));
      for (const s of inserted) await audit(db, { actorId: organization.id, action: 'organization.student_invited', targetType: 'user', targetId: s.id, metadata: { classId: c.id }, ...(ip ? { ip } : {}) });
      return classList(organization);
    },

    /** Creates a student account in the class (active at once); the temporary password is returned once. */
    async createStudent(organization: User, classId: string, input: { username: string; email: string | null; displayName: string }, ip?: string) {
      const c = await ownClass(organization, classId);
      const temporaryPassword = randomBytes(12).toString('base64url');
      const created = await db.transaction(async (tx) => {
        const [u] = await tx
          .insert(users)
          .values({ username: input.username, email: input.email, displayName: input.displayName, role: 'student', passwordHash: await hashPassword(temporaryPassword), mustChangePassword: true })
          .onConflictDoNothing()
          .returning({ id: users.id });
        if (!u) return null;
        await tx.insert(classStudents).values({ classId: c.id, studentId: u.id, status: 'active' });
        await syncClassAccess(tx, organization.id);
        return u;
      });
      if (!created) throw new AppError(409, 'ACCOUNT_EXISTS', 'An account with these details already exists');
      await audit(db, { actorId: organization.id, action: 'organization.student_created', targetType: 'user', targetId: created.id, metadata: { classId: c.id }, ...(ip ? { ip } : {}) });
      return { ...(await classList(organization)), temporaryPassword };
    },

    /** Removes a student from the class, or cancels the request; course access through the class goes. */
    async removeStudent(organization: User, classId: string, studentId: string, ip?: string) {
      const c = await ownClass(organization, classId);
      const gone = await db.transaction(async (tx) => {
        const rows = await tx.delete(classStudents).where(and(eq(classStudents.classId, c.id), eq(classStudents.studentId, studentId))).returning({ status: classStudents.status });
        if (!rows.length) return null;
        await tx.delete(notifications).where(and(eq(notifications.userId, studentId), eq(notifications.kind, 'class_invite'), eq(notifications.targetId, c.id)));
        await syncClassAccess(tx, organization.id);
        return must(rows[0]);
      });
      if (!gone) throw notFound();
      await audit(db, { actorId: organization.id, action: gone.status === 'pending' ? 'organization.student_invite_cancelled' : 'organization.student_removed', targetType: 'user', targetId: studentId, metadata: { classId: c.id }, ...(ip ? { ip } : {}) });
      return classList(organization);
    },

    /** Assigns one of the organization's own courses to the class: its active students can learn it. */
    async assignCourse(organization: User, classId: string, courseId: string, ip?: string) {
      const c = await ownClass(organization, classId);
      const course = await organizationCourse(organization, courseId);
      await db.transaction(async (tx) => {
        await tx.insert(classCourses).values({ classId: c.id, courseId: course.id }).onConflictDoNothing();
        await syncClassAccess(tx, organization.id);
      });
      await audit(db, { actorId: organization.id, action: 'organization.class_course_assigned', targetType: 'class', targetId: c.id, metadata: { courseId: course.id }, ...(ip ? { ip } : {}) });
      return classList(organization);
    },

    async unassignCourse(organization: User, classId: string, courseId: string, ip?: string) {
      const c = await ownClass(organization, classId);
      const gone = await db.transaction(async (tx) => {
        const rows = await tx.delete(classCourses).where(and(eq(classCourses.classId, c.id), eq(classCourses.courseId, courseId))).returning({ id: classCourses.courseId });
        if (rows.length) await syncClassAccess(tx, organization.id);
        return rows.length > 0;
      });
      if (!gone) throw notFound();
      await audit(db, { actorId: organization.id, action: 'organization.class_course_removed', targetType: 'class', targetId: c.id, metadata: { courseId }, ...(ip ? { ip } : {}) });
      return classList(organization);
    },

    /* ───── students ───── */

    async myClasses(student: User) {
      const items = await db
        .select({ id: classes.id, name: classes.name, organization: users.displayName, status: classStudents.status, createdAt: classStudents.createdAt })
        .from(classStudents)
        .innerJoin(classes, eq(classes.id, classStudents.classId))
        .innerJoin(users, eq(users.id, classes.organizationId))
        .where(eq(classStudents.studentId, student.id))
        .orderBy(asc(classes.name));
      return { items };
    },

    async acceptClass(student: User, classId: string) {
      const [c] = await db
        .select({ organizationId: classes.organizationId, status: classStudents.status })
        .from(classStudents)
        .innerJoin(classes, eq(classes.id, classStudents.classId))
        .where(and(eq(classStudents.classId, classId), eq(classStudents.studentId, student.id)))
        .limit(1);
      if (!c) throw notFound();
      if (c.status === 'pending') {
        await db.transaction(async (tx) => {
          await tx.update(classStudents).set({ status: 'active' }).where(and(eq(classStudents.classId, classId), eq(classStudents.studentId, student.id)));
          await syncClassAccess(tx, c.organizationId);
        });
        await audit(db, { actorId: student.id, action: 'class.joined', targetType: 'class', targetId: classId });
      }
      return this.myClasses(student);
    },

    /** Declines a request or leaves the class (course access through it goes). */
    async leaveClass(student: User, classId: string) {
      const [c] = await db.select({ organizationId: classes.organizationId }).from(classStudents).innerJoin(classes, eq(classes.id, classStudents.classId)).where(and(eq(classStudents.classId, classId), eq(classStudents.studentId, student.id))).limit(1);
      if (!c) throw notFound();
      await db.transaction(async (tx) => {
        await tx.delete(classStudents).where(and(eq(classStudents.classId, classId), eq(classStudents.studentId, student.id)));
        await syncClassAccess(tx, c.organizationId);
      });
      await audit(db, { actorId: student.id, action: 'class.left', targetType: 'class', targetId: classId });
      return this.myClasses(student);
    },

    /** Counts for the organization home: its courses, how many are published, and distinct learners across them. */
    async overview(organization: User) {
      const [c] = await db
        .select({ courses: sql<number>`count(*)::int`, published: sql<number>`count(*) filter (where ${courses.status} = 'published')::int` })
        .from(courses)
        .where(eq(courses.ownerId, organization.id));
      const [m] = await db
        .select({ students: sql<number>`count(distinct ${courseMembers.userId})::int` })
        .from(courseMembers)
        .innerJoin(courses, eq(courses.id, courseMembers.courseId))
        .where(eq(courses.ownerId, organization.id));
      return { courses: c?.courses ?? 0, published: c?.published ?? 0, students: m?.students ?? 0 };
    },

    /**
     * Active teacher accounts the organization can invite: name and username only (no email), not yet linked to this organization,
     * optionally filtered by name/username. Capped so it can't be used to dump the user table.
     */
    async directory(organization: User, q: string) {
      const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      const items = await db
        .select({ id: users.id, username: users.username, displayName: users.displayName })
        .from(users)
        .where(
          and(
            eq(users.role, 'teacher'),
            eq(users.disabled, false),
            notExists(db.select({ one: sql`1` }).from(organizationTeachers).where(and(eq(organizationTeachers.organizationId, organization.id), eq(organizationTeachers.teacherId, users.id)))),
            q ? or(ilike(users.displayName, like), ilike(users.username, like)) : undefined,
          ),
        )
        .orderBy(asc(users.displayName))
        .limit(20);
      return { items };
    },

    /** Asks an existing teacher (by username or email) to join the organization; they accept from their notifications. */
    async link(organization: User & { displayName: string }, identifier: string, ip?: string) {
      const id = identifier.trim().toLowerCase();
      const [t] = await db
        .select({ id: users.id })
        .from(users)
        .where(and(or(eq(users.username, id), eq(users.email, id)), eq(users.role, 'teacher'), eq(users.disabled, false)))
        .limit(1);
      if (!t) throw new AppError(404, 'TEACHER_NOT_FOUND', 'No teacher account matches');
      const inserted = await db.insert(organizationTeachers).values({ organizationId: organization.id, teacherId: t.id, status: 'pending' }).onConflictDoNothing().returning();
      if (!inserted.length) throw new AppError(409, 'ALREADY_LINKED', 'This teacher is already linked or invited');
      await notify(db, [{ userId: t.id, kind: 'organization_invite', targetId: organization.id, text: organization.displayName }]);
      await audit(db, { actorId: organization.id, action: 'organization.teacher_invited', targetType: 'user', targetId: t.id, ...(ip ? { ip } : {}) });
      return teachers(organization);
    },

    /**
     * Creates a teacher account linked to the organization. The temporary password is returned once, for the organization to
     * hand over; the teacher must change it at first sign-in.
     */
    async createTeacher(organization: User, input: { username: string; email: string; displayName: string }, ip?: string) {
      const temporaryPassword = randomBytes(12).toString('base64url');
      const created = await db.transaction(async (tx) => {
        const [u] = await tx
          .insert(users)
          .values({ ...input, role: 'teacher', passwordHash: await hashPassword(temporaryPassword), mustChangePassword: true })
          .onConflictDoNothing()
          .returning({ id: users.id });
        if (!u) return null;
        await tx.insert(organizationTeachers).values({ organizationId: organization.id, teacherId: u.id, status: 'active' });
        return u;
      });
      // Same answer for a taken username or email; don't reveal which.
      if (!created) throw new AppError(409, 'ACCOUNT_EXISTS', 'An account with these details already exists');
      await audit(db, { actorId: organization.id, action: 'organization.teacher_created', targetType: 'user', targetId: created.id, ...(ip ? { ip } : {}) });
      return { ...(await teachers(organization)), temporaryPassword };
    },

    /** Unlinks an active teacher, or cancels a pending invitation (its notification is withdrawn too). */
    async unlink(organization: User, teacherId: string, ip?: string) {
      const link = await linkOf(organization.id, teacherId);
      if (!link) throw notFound();
      const pending = link.status === 'pending';
      await db.transaction(async (tx) => {
        await tx.delete(courseStaff).where(and(eq(courseStaff.userId, teacherId), inArray(courseStaff.courseId, tx.select({ id: courses.id }).from(courses).where(eq(courses.ownerId, organization.id)))));
        await tx.delete(organizationTeachers).where(and(eq(organizationTeachers.organizationId, organization.id), eq(organizationTeachers.teacherId, teacherId)));
        if (pending) await tx.delete(notifications).where(and(eq(notifications.userId, teacherId), eq(notifications.kind, 'organization_invite'), eq(notifications.targetId, organization.id)));
      });
      await audit(db, { actorId: organization.id, action: pending ? 'organization.invite_cancelled' : 'organization.teacher_unlinked', targetType: 'user', targetId: teacherId, ...(ip ? { ip } : {}) });
      return teachers(organization);
    },

    staff,

    /** Assigns (or changes the role of) an active linked teacher on one of the organization's courses. */
    async assign(organization: User, courseId: string, teacherId: string, role: StaffRole, ip?: string) {
      const c = await organizationCourse(organization, courseId);
      const link = await linkOf(organization.id, teacherId);
      if (link?.status !== 'active') throw new AppError(400, 'NOT_LINKED', 'Only teachers linked to the organization can be assigned');
      const [prior] = await db.select({ role: courseStaff.role }).from(courseStaff).where(and(eq(courseStaff.courseId, c.id), eq(courseStaff.userId, teacherId))).limit(1);
      await db.insert(courseStaff).values({ courseId: c.id, userId: teacherId, role }).onConflictDoUpdate({ target: [courseStaff.courseId, courseStaff.userId], set: { role } });
      if (!prior) await notify(db, [{ userId: teacherId, kind: 'course_assigned', targetId: c.id, text: c.title }]);
      if (prior?.role !== role) await audit(db, { actorId: organization.id, action: 'course.staff_set', targetType: 'course', targetId: c.id, metadata: { teacherId, from: prior?.role ?? null, to: role }, ...(ip ? { ip } : {}) });
      return staff(organization, c.id);
    },

    async unassign(organization: User, courseId: string, teacherId: string, ip?: string) {
      const c = await organizationCourse(organization, courseId);
      const gone = await db.delete(courseStaff).where(and(eq(courseStaff.courseId, c.id), eq(courseStaff.userId, teacherId))).returning({ role: courseStaff.role });
      if (!gone.length) throw notFound();
      await audit(db, { actorId: organization.id, action: 'course.staff_removed', targetType: 'course', targetId: c.id, metadata: { teacherId, role: must(gone[0]).role }, ...(ip ? { ip } : {}) });
      return staff(organization, c.id);
    },

    /* ───── teachers ───── */

    async myOrganizations(teacher: User) {
      const rows = await db
        .select({ id: users.id, displayName: users.displayName, status: organizationTeachers.status, createdAt: organizationTeachers.createdAt })
        .from(organizationTeachers)
        .innerJoin(users, eq(users.id, organizationTeachers.organizationId))
        .where(and(eq(organizationTeachers.teacherId, teacher.id), eq(users.role, 'organization')))
        .orderBy(asc(users.displayName));
      const counts = rows.length
        ? await db
            .select({ organizationId: courses.ownerId, n: sql<number>`count(*)::int` })
            .from(courseStaff)
            .innerJoin(courses, eq(courses.id, courseStaff.courseId))
            .where(and(eq(courseStaff.userId, teacher.id), inArray(courses.ownerId, rows.map((r) => r.id))))
            .groupBy(courses.ownerId)
        : [];
      return { items: rows.map((r) => ({ ...r, courseCount: counts.find((c) => c.organizationId === r.id)?.n ?? 0 })) };
    },

    async accept(teacher: User, organizationId: string) {
      const link = await linkOf(organizationId, teacher.id);
      if (!link) throw notFound();
      if (link.status === 'pending') {
        await db.update(organizationTeachers).set({ status: 'active' }).where(and(eq(organizationTeachers.organizationId, organizationId), eq(organizationTeachers.teacherId, teacher.id)));
        await audit(db, { actorId: teacher.id, action: 'organization.link_accepted', targetType: 'user', targetId: organizationId });
      }
      return this.myOrganizations(teacher);
    },

    /** Declines an invitation or leaves the organization (its course assignments go too). */
    async leave(teacher: User, organizationId: string) {
      if (!(await linkOf(organizationId, teacher.id))) throw notFound();
      await dropStaff(organizationId, teacher.id);
      await db.delete(organizationTeachers).where(and(eq(organizationTeachers.organizationId, organizationId), eq(organizationTeachers.teacherId, teacher.id)));
      await audit(db, { actorId: teacher.id, action: 'organization.link_left', targetType: 'user', targetId: organizationId });
      return this.myOrganizations(teacher);
    },
  };
}
export type OrganizationsService = ReturnType<typeof createOrganizationsService>;
