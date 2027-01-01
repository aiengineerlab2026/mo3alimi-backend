import { accessOf, canTeach, discoverable } from './course-access.js';
import type { Role } from '../../shared/http/access.js';
import { randomUUID } from 'node:crypto';
import { and, asc, count, desc, eq, inArray, isNotNull, lt, ne, or, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { courseDocuments, courseImages, courseInvites, courseMembers, courses, courseLessons, examQuestions, exams, learningResults, learningSessions, lessonEvaluations, lessonReferences, teachingParts, users } from '../../db/schema.js';
import { currentRating, type Rating } from './evaluation.js';
import { audit } from '../../shared/audit.js';
import { notify } from '../../shared/notify.js';
import { AppError, must } from '../../shared/http/errors.js';
import { withoutIdentity } from './courses.service.js';
import type { CourseImageFiles } from './course-images.js';
import { readAudience } from './audience.js';

/** Increasing timestamps for rows inserted together (Date.now() never goes back, +i keeps them apart). */
const inOrder = (i: number) => new Date(Date.now() + i);

type User = { id: string; role: Role };
type Course = typeof courses.$inferSelect;
const notFound = () => new AppError(404, 'NOT_FOUND', 'Resource not found');
const PAGE = 24;
const MEMBERS_MAX = 500;

/**
 * Who can see and learn a course: public catalog, joining, invitations, members and their progress, profiles, and
 * duplicating admin courses. Every query is scoped to the caller in SQL; what they can't see is a 404.
 */
export function createCommunityService(db: Db, images: CourseImageFiles) {
  /** Owner name and image times for course cards. */
  async function cards(rows: Course[]) {
    if (!rows.length) return [];
    const ids = rows.map((c) => c.id);
    const [owners, imgs, counts] = await Promise.all([
      db.select({ id: users.id, displayName: users.displayName, role: users.role }).from(users).where(inArray(users.id, [...new Set(rows.map((c) => c.ownerId))])),
      db.select({ courseId: courseImages.courseId, slot: courseImages.slot, at: courseImages.updatedAt, key: courseImages.storageKey }).from(courseImages).where(inArray(courseImages.courseId, ids)),
      db.select({ courseId: courseLessons.courseId, title: courseLessons.title }).from(courseLessons).where(inArray(courseLessons.courseId, ids)).orderBy(asc(courseLessons.position)),
    ]);
    return rows.map((c) => {
      const o = owners.find((x) => x.id === c.ownerId);
      const img = (slot: string) => imgs.find((i) => i.courseId === c.id && i.slot === slot);
      const at = (slot: string) => img(slot)?.at.toISOString() ?? null;
      return {
        id: c.id,
        title: c.title,
        description: c.description,
        grade: c.grade,
        language: c.language as 'ar' | 'en',
        visibility: c.visibility,
        logoAt: at('logo'),
        bannerAt: at('banner'),
        logoUrl: images.url(img('logo')?.key),
        bannerUrl: images.url(img('banner')?.key),
        lessons: counts.filter((x) => x.courseId === c.id).map((x) => x.title),
        lessonCount: counts.filter((x) => x.courseId === c.id).length,
        owner: { id: c.ownerId, displayName: o?.displayName ?? '', role: o?.role ?? 'teacher' },
      };
    });
  }

  /** Each learner's place in the course (their kind=student session), as lesson/part and a rough percentage. */
  async function progressOf(courseId: string, userIds: string[]) {
    type Evaluation = { lessonId: string; lessonIndex: number; rating: Rating | null; correct: number; questions: number; completedQuestions: number; completedParts: number; understoodParts: number; advancedQuestions: number; completed: boolean };
    const out = new Map<string, { status: 'not_started' | 'active' | 'finished'; lessonIndex: number; lessonCount: number; partIndex: number; percent: number; lastActiveAt: Date | null; evaluations: Evaluation[] }>();
    const lessons = await db
      .select({ id: courseLessons.id, parts: count(teachingParts.id) })
      .from(courseLessons)
      .leftJoin(teachingParts, eq(teachingParts.lessonId, courseLessons.id))
      .where(eq(courseLessons.courseId, courseId))
      .groupBy(courseLessons.id)
      .orderBy(asc(courseLessons.position));
    const sessions = userIds.length
      ? await db
          .select({ id: learningSessions.id, userId: learningSessions.userId, lessonId: learningSessions.lessonId, partIndex: learningSessions.partIndex, status: learningSessions.status, updatedAt: learningSessions.updatedAt })
          .from(learningSessions)
          .where(and(eq(learningSessions.courseId, courseId), eq(learningSessions.kind, 'student'), inArray(learningSessions.userId, userIds)))
      : [];
    const evals = sessions.length ? await db.select().from(lessonEvaluations).where(inArray(lessonEvaluations.sessionId, sessions.map((x) => x.id))) : [];
    const learnable = lessons.filter((x) => x.parts > 0);
    for (const u of userIds) {
      const s = sessions.find((x) => x.userId === u);
      const at = s ? learnable.findIndex((x) => x.id === s.lessonId) : -1;
      const parts = learnable[at]?.parts ?? 1;
      const finished = s?.status === 'finished';
      const percent = !s ? 0 : finished ? 100 : Math.round(((Math.max(0, at) + Math.min(1, s.partIndex / parts)) / Math.max(1, learnable.length)) * 100);
      out.set(u, { status: !s ? 'not_started' : finished ? 'finished' : 'active', lessonIndex: Math.max(0, at), lessonCount: learnable.length, partIndex: s?.partIndex ?? 0, percent, lastActiveAt: s?.updatedAt ?? null,
        evaluations: evals
          .filter((e) => e.sessionId === s?.id)
          .map((e) => ({ lessonId: e.lessonId, lessonIndex: lessons.findIndex((x) => x.id === e.lessonId), rating: currentRating(e), correct: e.correct, questions: e.questions, completedQuestions: e.completedQuestions, completedParts: e.completedParts, understoodParts: e.understoodParts, advancedQuestions: e.advancedQuestions, completed: !!e.completedAt }))
          .sort((a, b) => a.lessonIndex - b.lessonIndex),
      });
    }
    return out;
  }

  async function ownCourse(user: User, courseId: string) {
    const [c] = await db.select().from(courses).where(and(eq(courses.id, courseId), canTeach(user.id))).limit(1);
    if (!c) throw notFound();
    return c;
  }

  async function members(owner: User, courseId: string) {
    const c = await ownCourse(owner, courseId);
    const rows = await db
      .select({ userId: courseMembers.userId, joinedAt: courseMembers.createdAt, displayName: users.displayName, role: users.role })
      .from(courseMembers)
      .innerJoin(users, eq(users.id, courseMembers.userId))
      .where(eq(courseMembers.courseId, c.id))
      .orderBy(asc(courseMembers.createdAt))
      .limit(MEMBERS_MAX);
    const progress = await progressOf(c.id, rows.map((r) => r.userId));
    const invites = await db
      .select({ id: courseInvites.id, userId: courseInvites.userId, displayName: users.displayName, createdAt: courseInvites.createdAt })
      .from(courseInvites)
      .innerJoin(users, eq(users.id, courseInvites.userId))
      .where(eq(courseInvites.courseId, c.id))
      .orderBy(desc(courseInvites.createdAt))
      .limit(MEMBERS_MAX);
    return { members: rows.map((r) => ({ ...r, progress: must(progress.get(r.userId)) })), invites };
  }

  return {
    /** Discoverable courses, newest first. `templates`: only published admin courses (the library organizations clone from; others never see admin courses). */
    /** Explore for visitors: what a student would see listed (public, published, not library courses). */
    async publicCatalog(cursor?: string) {
      const r = await this.catalog(null, { cursor });
      return { items: r.items.map(({ id, title, description, language, grade, lessonCount, owner, logoAt, bannerAt, logoUrl, bannerUrl }) => ({ id, title, description, language, grade, lessonCount, logoAt, bannerAt, logoUrl, bannerUrl, teacher: owner.displayName })), nextCursor: r.nextCursor };
    },

    /** A listed course's logo or banner for visitors: only courses the public catalog shows (404 otherwise). */
    async publicImage(courseId: string, slot: 'logo' | 'banner') {
      const [img] = await db
        .select({ kind: courseImages.kind, content: courseImages.content, storageKey: courseImages.storageKey })
        .from(courseImages)
        .innerJoin(courses, eq(courses.id, courseImages.courseId))
        .where(and(eq(courseImages.courseId, courseId), eq(courseImages.slot, slot), discoverable('student')))
        .limit(1);
      const bytes = img ? await images.read(img) : null;
      if (!img || !bytes) throw notFound();
      return { kind: img.kind, content: bytes };
    },

    async catalog(user: User | null, opts: { cursor?: string; templates?: boolean }) {
      let after: { at: Date; id: string } | null = null;
      if (opts.cursor) {
        const [at, id] = Buffer.from(opts.cursor, 'base64url').toString().split('|');
        if (!at || !id || Number.isNaN(Date.parse(at)) || !/^[0-9a-f-]{36}$/.test(id)) throw new AppError(400, 'VALIDATION_ERROR', 'Invalid cursor');
        after = { at: new Date(at), id };
      }
      const rows = await db
        .select({ c: courses })
        .from(courses)
        .innerJoin(users, eq(users.id, courses.ownerId))
        .where(
          and(
            discoverable(user?.role ?? 'student'),
            opts.templates ? eq(users.role, 'admin') : undefined,
            after ? or(lt(courses.createdAt, after.at), and(eq(courses.createdAt, after.at), lt(courses.id, after.id))) : undefined,
          ),
        )
        .orderBy(desc(courses.createdAt), desc(courses.id))
        .limit(PAGE + 1);
      const page = rows.slice(0, PAGE).map((r) => r.c);
      const joined =
        user && page.length
          ? new Set((await db.select({ id: courseMembers.courseId }).from(courseMembers).where(and(eq(courseMembers.userId, user.id), inArray(courseMembers.courseId, page.map((c) => c.id))))).map((r) => r.id))
          : new Set<string>();
      const last = page.at(-1);
      return {
        items: (await cards(page)).map((c) => ({ ...c, joined: joined.has(c.id), isOwner: c.owner.id === user?.id })),
        nextCursor: rows.length > PAGE && last ? Buffer.from(`${last.createdAt.toISOString()}|${last.id}`).toString('base64url') : null,
      };
    },

    /** A course's public face: visible to its owner, members, invited users, and anyone when public. */
    async overview(user: User, courseId: string) {
      const [row] = await db
        .select({ c: courses, member: courseMembers.userId, inviteId: courseInvites.id, access: accessOf(user.id) })
        .from(courses)
        .leftJoin(courseMembers, and(eq(courseMembers.courseId, courses.id), eq(courseMembers.userId, user.id)))
        .leftJoin(courseInvites, and(eq(courseInvites.courseId, courses.id), eq(courseInvites.userId, user.id)))
        .where(and(eq(courses.id, courseId), or(canTeach(user.id), discoverable(user.role), isNotNull(courseMembers.userId), isNotNull(courseInvites.id))))
        .limit(1);
      if (!row) throw notFound();
      const [card] = await cards([row.c]);
      const outline = await db
        .select({ id: courseLessons.id, title: courseLessons.title, summary: courseLessons.summary, parts: count(teachingParts.id) })
        .from(courseLessons)
        .leftJoin(teachingParts, eq(teachingParts.lessonId, courseLessons.id))
        .where(eq(courseLessons.courseId, row.c.id))
        .groupBy(courseLessons.id)
        .orderBy(asc(courseLessons.position));
      const partTitles = outline.length
        ? await db.select({ lessonId: teachingParts.lessonId, title: teachingParts.title }).from(teachingParts).where(inArray(teachingParts.lessonId, outline.map((o) => o.id))).orderBy(asc(teachingParts.position))
        : [];
      const joined = !!row.member;
      return {
        ...must(card),
        // Lesson details for the outline: summary and part titles only, never part content or answers.
        targetAudience: readAudience(row.c.audience).targetAudience,
        updatedAt: row.c.updatedAt,
        lessons: outline.filter((s) => s.parts > 0).map((s) => ({ id: s.id, title: s.title, summary: s.summary, parts: s.parts, partTitles: partTitles.filter((p) => p.lessonId === s.id).map((p) => p.title) })),
        // Staff (owner, editor, assigned teacher) manage it rather than join it.
        isOwner: row.access !== null,
        joined,
        invited: !!row.inviteId,
        // Organizations never learn a course: they clone it (and preview it read-only) instead.
        canJoin: user.role !== 'organization' && row.access === null && !joined && (row.c.visibility === 'public' || !!row.inviteId),
        // The admin library is for organizations: they clone a course, then assign it to their teachers.
        canDuplicate: user.role === 'organization' && card?.owner.role === 'admin' && row.c.status === 'published',
        progress: joined ? (await progressOf(row.c.id, [user.id])).get(user.id) ?? null : null,
      };
    },

    /** Joins a public course, or one the caller was invited to (the invite is used up). */
    async join(user: User, courseId: string) {
      const view = await this.overview(user, courseId);
      if (view.isOwner) throw new AppError(409, 'OWN_COURSE', 'You own this course');
      if (!view.joined) {
        if (!view.canJoin) throw notFound();
        await db.transaction(async (tx) => {
          await tx.insert(courseMembers).values({ courseId, userId: user.id }).onConflictDoNothing();
          await tx.delete(courseInvites).where(and(eq(courseInvites.courseId, courseId), eq(courseInvites.userId, user.id)));
        });
      }
      return this.overview(user, courseId);
    },

    members,

    /**
     * How learners did on each lesson's questions with the tutor: right on the first answer, understood in the end,
     * and how many answers it took. The first answer is the one that counts; later ones show the recovery.
     */
    async analytics(owner: User, courseId: string) {
      const c = await ownCourse(owner, courseId);
      const lessons = await db.select({ id: courseLessons.id, title: courseLessons.title }).from(courseLessons).where(eq(courseLessons.courseId, c.id)).orderBy(asc(courseLessons.position));
      const parts = lessons.length
        ? await db.select({ lessonId: teachingParts.lessonId, title: teachingParts.title, question: teachingParts.question }).from(teachingParts).where(inArray(teachingParts.lessonId, lessons.map((l) => l.id))).orderBy(asc(teachingParts.position))
        : [];
      const results = await db
        .select({ lessonId: learningResults.lessonId, partIndex: learningResults.partIndex, correct: learningResults.correct, comprehension: learningResults.comprehension, answerAttempts: learningResults.answerAttempts })
        .from(learningResults)
        .innerJoin(learningSessions, eq(learningSessions.id, learningResults.sessionId))
        .where(and(eq(learningSessions.courseId, c.id), eq(learningSessions.kind, 'student'), isNotNull(learningResults.correct)));
      const pct = (n: number, d: number) => (d ? Math.round((n / d) * 100) : null);
      const out = lessons.map((l, li) => {
        const own = parts.filter((p) => p.lessonId === l.id);
        const questions = own.flatMap((p, i) => {
          if (!p.question) return [];
          const on = results.filter((r) => r.lessonId === l.id && r.partIndex === i);
          return [
            {
              partIndex: i,
              title: p.title,
              answered: on.length,
              firstTryAccuracy: pct(on.filter((r) => r.correct).length, on.length),
              understoodAccuracy: pct(on.filter((r) => r.comprehension === 'understood').length, on.length),
              avgAnswers: on.length ? Math.round((on.reduce((s, r) => s + Math.max(1, r.answerAttempts), 0) / on.length) * 10) / 10 : null,
            },
          ];
        });
        const on = results.filter((r) => r.lessonId === l.id);
        return { id: l.id, index: li, title: l.title, questions, answered: on.length, firstTryAccuracy: pct(on.filter((r) => r.correct).length, on.length) };
      });
      // Weakest questions first: the lowest first-try accuracy among those answered.
      const weakest = out
        .flatMap((l) => l.questions.filter((q) => q.answered).map((q) => ({ lessonIndex: l.index, lessonTitle: l.title, ...q })))
        .sort((a, b) => (a.firstTryAccuracy ?? 0) - (b.firstTryAccuracy ?? 0))
        .slice(0, 5);
      return { lessons: out, weakest };
    },

    /**
     * Invites a list of emails at once. Each email that belongs to an active account gets an invitation (shown in
     * their invitations); members and the owner are skipped; emails without an account are reported back.
     * ponytail: existing accounts only. Holding invites for unknown emails needs verified emails first, or anyone
     * registering with a student's address would take their place in a private course.
     */
    async invite(owner: User, courseId: string, emails: string[]) {
      const c = await ownCourse(owner, courseId);
      const wanted = [...new Set(emails.map((e) => e.trim().toLowerCase()))];
      const found = await db
        .select({ id: users.id, email: users.email })
        .from(users)
        .where(and(inArray(users.email, wanted), eq(users.disabled, false)));
      const joined = found.length
        ? new Set((await db.select({ id: courseMembers.userId }).from(courseMembers).where(and(eq(courseMembers.courseId, c.id), inArray(courseMembers.userId, found.map((u) => u.id))))).map((r) => r.id))
        : new Set<string>();
      const results = { invited: [] as string[], alreadyMember: [] as string[], notFound: [] as string[] };
      const toInvite: string[] = [];
      for (const email of wanted) {
        const u = found.find((x) => x.email === email);
        if (!u) results.notFound.push(email);
        else if (u.id === c.ownerId || joined.has(u.id)) results.alreadyMember.push(email);
        else {
          results.invited.push(email);
          toInvite.push(u.id);
        }
      }
      if (toInvite.length) {
        const added = await db.insert(courseInvites).values(toInvite.map((userId) => ({ courseId: c.id, userId, invitedBy: owner.id }))).onConflictDoNothing().returning({ userId: courseInvites.userId });
        await notify(db, added.map((a) => ({ userId: a.userId, kind: 'course_invite' as const, targetId: c.id, text: c.title })));
      }
      await audit(db, { actorId: owner.id, action: 'course.invites_sent', targetType: 'course', targetId: c.id, metadata: { requested: wanted.length, invited: toInvite.length } });
      return { ...(await members(owner, c.id)), results };
    },

    async cancelInvite(owner: User, courseId: string, inviteId: string) {
      const c = await ownCourse(owner, courseId);
      await db.delete(courseInvites).where(and(eq(courseInvites.id, inviteId), eq(courseInvites.courseId, c.id)));
      return members(owner, c.id);
    },

    /** Removes a learner from the course; their progress and results go with them. */
    async removeMember(owner: User, courseId: string, userId: string) {
      const c = await ownCourse(owner, courseId);
      await db.transaction(async (tx) => {
        await tx.delete(courseMembers).where(and(eq(courseMembers.courseId, c.id), eq(courseMembers.userId, userId)));
        await tx.delete(learningSessions).where(and(eq(learningSessions.courseId, c.id), eq(learningSessions.userId, userId), eq(learningSessions.kind, 'student')));
      });
      return members(owner, c.id);
    },

    async myInvites(user: User) {
      const rows = await db
        .select({ id: courseInvites.id, c: courses, createdAt: courseInvites.createdAt })
        .from(courseInvites)
        .innerJoin(courses, eq(courses.id, courseInvites.courseId))
        .where(eq(courseInvites.userId, user.id))
        .orderBy(desc(courseInvites.createdAt))
        .limit(100);
      const list = await cards(rows.map((r) => r.c));
      return { items: rows.map((r, i) => ({ id: r.id, createdAt: r.createdAt, course: must(list[i]) })) };
    },

    async declineInvite(user: User, inviteId: string) {
      await db.delete(courseInvites).where(and(eq(courseInvites.id, inviteId), eq(courseInvites.userId, user.id)));
    },

    /** Courses the caller joined, with their progress. */
    async myLearning(user: User) {
      const rows = await db
        .select({ c: courses, profileVisible: courseMembers.profileVisible })
        .from(courseMembers)
        .innerJoin(courses, eq(courses.id, courseMembers.courseId))
        .where(eq(courseMembers.userId, user.id))
        .orderBy(desc(courseMembers.createdAt))
        .limit(200);
      const list = await cards(rows.map((r) => r.c));
      const items = await Promise.all(rows.map(async (r, i) => ({ ...must(list[i]), profileVisible: r.profileVisible, certificate: r.c.certificate !== 'none', progress: must((await progressOf(r.c.id, [user.id])).get(user.id)) })));
      return { items };
    },

    /**
     * The learner's completion certificate: only their own, only for a course they belong to and finished as a student.
     * ponytail: derived from the finished session (its id is the certificate number), not stored; a table if certificates need revoking or public verification.
     */
    async certificate(user: User, courseId: string) {
      const [row] = await db
        .select({ id: learningSessions.id, completedAt: learningSessions.updatedAt, course: courses.title, template: courses.certificate, publisher: users.displayName })
        .from(learningSessions)
        .innerJoin(courseMembers, and(eq(courseMembers.courseId, learningSessions.courseId), eq(courseMembers.userId, user.id)))
        .innerJoin(courses, eq(courses.id, learningSessions.courseId))
        .innerJoin(users, eq(users.id, courses.ownerId))
        .where(and(eq(learningSessions.courseId, courseId), eq(learningSessions.userId, user.id), eq(learningSessions.kind, 'student'), eq(learningSessions.status, 'finished'), ne(courses.certificate, 'none')))
        .limit(1);
      if (!row) throw notFound();
      const [me] = await db.select({ name: users.displayName }).from(users).where(eq(users.id, user.id)).limit(1);
      const [lessons] = await db.select({ n: count() }).from(courseLessons).where(eq(courseLessons.courseId, courseId));
      return { number: row.id.slice(0, 8).toUpperCase(), template: row.template, learner: me?.name ?? '', course: row.course, publisher: row.publisher, lessons: lessons?.n ?? 0, completedAt: row.completedAt };
    },

    async setLearningVisible(user: User, courseId: string, profileVisible: boolean) {
      const [row] = await db.update(courseMembers).set({ profileVisible }).where(and(eq(courseMembers.courseId, courseId), eq(courseMembers.userId, user.id))).returning({ id: courseMembers.courseId });
      if (!row) throw notFound();
    },

    /**
     * A profile page, for signed-in users: name, role, headline, about, and the courses its owner chose to show.
     * Looking at your own profile lists every course, with whether it is shown.
     */
    async profile(viewer: User, userId: string) {
      const [u] = await db
        .select({ id: users.id, displayName: users.displayName, role: users.role, headline: users.headline, bio: users.bio, createdAt: users.createdAt })
        .from(users)
        .where(and(eq(users.id, userId), eq(users.disabled, false)))
        .limit(1);
      if (!u) throw notFound();
      const own = viewer.id === u.id;
      const taught = await db
        .select()
        .from(courses)
        .where(and(eq(courses.ownerId, u.id), own ? undefined : eq(courses.profileVisible, true)))
        .orderBy(desc(courses.createdAt))
        .limit(100);
      const learned = await db
        .select({ c: courses, profileVisible: courseMembers.profileVisible })
        .from(courseMembers)
        .innerJoin(courses, eq(courses.id, courseMembers.courseId))
        .where(and(eq(courseMembers.userId, u.id), own ? undefined : eq(courseMembers.profileVisible, true)))
        .orderBy(desc(courseMembers.createdAt))
        .limit(100);
      const [teaches, learns] = await Promise.all([cards(taught), cards(learned.map((r) => r.c))]);
      return {
        ...u,
        own,
        teaches: teaches.map((c, i) => ({ ...c, profileVisible: must(taught[i]).profileVisible })),
        learns: learns.map((c, i) => ({ ...c, profileVisible: must(learned[i]).profileVisible })),
      };
    },

    async updateProfile(user: User, input: { headline?: string; bio?: string }) {
      await db
        .update(users)
        .set({ ...(input.headline !== undefined && { headline: input.headline }), ...(input.bio !== undefined && { bio: input.bio }) })
        .where(eq(users.id, user.id));
      return this.profile(user, user.id);
    },

    /**
     * An organization's own copy of a published admin course: settings, images, lessons, saved parts, reference documents
     * and their embeddings. Drafts, videos, assessments and narration clips are not copied (narration is made on
     * demand). The copy is private until the teacher publishes it.
     */
    async duplicate(user: User, courseId: string) {
      const [src] = await db
        .select({ c: courses })
        .from(courses)
        .innerJoin(users, eq(users.id, courses.ownerId))
        .where(and(eq(courses.id, courseId), eq(courses.status, 'published'), eq(users.role, 'admin')))
        .limit(1);
      if (!src) throw notFound();
      const c = src.c;
      const made = await db.transaction(async (tx) => {
        const [copy] = await tx
          .insert(courses)
          .values({ ownerId: user.id, title: c.title, language: c.language, description: c.description, grade: c.grade, narrationVoice: c.narrationVoice, narrationAccent: c.narrationAccent, audience: c.audience, sourceCourseId: c.id, visibility: 'private' })
          .returning({ id: courses.id });
        const id = must(copy).id;
        const docs = await tx.select({ id: courseDocuments.id }).from(courseDocuments).where(eq(courseDocuments.courseId, c.id));
        const docMap = new Map(docs.map((d) => [d.id, randomUUID()]));
        for (const [from, to] of docMap) {
          await tx.execute(sql`
            insert into ${courseDocuments} (id, course_id, uploaded_by, file_name, kind, size_bytes, sha256, status, error_code, unit_count, unit_labels, units, flagged, content)
            select ${to}, ${id}, ${user.id}, file_name, kind, size_bytes, sha256, status, error_code, unit_count, unit_labels, units, flagged, content from ${courseDocuments} where id = ${from}`);
          await tx.execute(sql`
            insert into app.document_chunks (course_id, document_id, unit, chunk_index, content, embedding_model, embedding)
            select ${id}, ${to}, unit, chunk_index, content, embedding_model, embedding from app.document_chunks where document_id = ${from}`);
        }
        // Document ids inside part visuals point at the copies (uuids are unique, so text replacement is exact).
        const remap = <T>(v: T): T => {
          let s = JSON.stringify(v);
          for (const [from, to] of docMap) s = s.replaceAll(from, to);
          return JSON.parse(s) as T;
        };
        const lessons = await tx.select().from(courseLessons).where(eq(courseLessons.courseId, c.id)).orderBy(asc(courseLessons.position));
        const lessonMap = new Map<string, string>();
        for (const s of lessons) {
          const [ns] = await tx
            .insert(courseLessons)
            .values({ ...withoutIdentity(s), courseId: id, dueAt: null, draftPlan: null, lastError: null, autoAssessment: false, status: s.status === 'generating' || s.status === 'review' || s.status === 'failed' ? (s.generatedAt ? 'ready' : 'draft') : s.status })
            .returning({ id: courseLessons.id });
          const sid = must(ns).id;
          lessonMap.set(s.id, sid);
          const parts = await tx.select().from(teachingParts).where(eq(teachingParts.lessonId, s.id));
          if (parts.length) await tx.insert(teachingParts).values(parts.map((p) => ({ ...withoutIdentity(p), lessonId: sid, visuals: remap(p.visuals) })));
          const refs = await tx.select().from(lessonReferences).where(eq(lessonReferences.lessonId, s.id));
          if (refs.length) await tx.insert(lessonReferences).values(refs.map((r, i) => ({ lessonId: sid, documentId: must(docMap.get(r.documentId)), fromUnit: r.fromUnit, toUnit: r.toUnit, showDuringExplanation: r.showDuringExplanation, createdAt: inOrder(i) })));
        }
        // The course's published exams come along as the clone's drafts, linked to the copied lessons.
        // ponytail: copied here, in the clone's transaction, rather than through the exams service (which has no tx API).
        const linked = await tx.select().from(exams).where(and(eq(exams.courseId, c.id), eq(exams.status, 'published')));
        for (const e of linked) {
          const [ne] = await tx
            .insert(exams)
            .values({ ownerId: user.id, courseId: id, lessonId: e.lessonId ? (lessonMap.get(e.lessonId) ?? null) : null, title: e.title, description: e.description, language: e.language, totalMarks: e.totalMarks, timeLimitMinutes: e.timeLimitMinutes, maxAttempts: e.maxAttempts, sourceExamId: e.id })
            .returning({ id: exams.id });
          const qs = await tx.select().from(examQuestions).where(eq(examQuestions.examId, e.id));
          if (qs.length) await tx.insert(examQuestions).values(qs.map((q) => ({ position: q.position, type: q.type, prompt: q.prompt, marks: q.marks, options: q.options, correctOptionId: q.correctOptionId, pairs: q.pairs, shuffle: q.shuffle, expectedAnswer: q.expectedAnswer, rubric: q.rubric, topic: q.topic, source: q.source, examId: must(ne).id, lessonId: q.lessonId ? (lessonMap.get(q.lessonId) ?? null) : null })));
        }
        return { id };
      });
      await images.copy(c.id, made.id); // after commit: object storage can't join the transaction
      return made;
    },
  };
}
export type CommunityService = ReturnType<typeof createCommunityService>;
