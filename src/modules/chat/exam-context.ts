import { and, asc, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { courseLessons, courses, examAttempts, examQuestions, exams, users } from '../../db/schema.js';
import type { AuthUser } from '../../shared/http/access.js';

const MAX_EXAMS = 30; // own exams listed
const MAX_LIBRARY = 30; // library exams listed
const DETAILED = 12; // own exams (newest first) that also list their questions
const LIBRARY_DETAILED = 8;
const MAX_QUESTIONS = 25; // per detailed exam

/** Untrusted text into a data message: one line, capped, no tags it could open or close. */
const field = (s: string | null | undefined, max: number) => {
  const t = (s ?? '').replace(/\s+/g, ' ').trim().replace(/</g, '‹');
  return t.length <= max ? t : `${t.slice(0, max)}…`;
};
const day = (d: Date | null) => (d ? d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : null);

type Q = typeof examQuestions.$inferSelect;
/** The answer key: only for the author's own exams, never for library exams owned by someone else. */
const key = (q: Q) => {
  if (q.type === 'multiple_choice') return field(q.options?.find((o) => o.id === q.correctOptionId)?.text, 60);
  if (q.type === 'matching') return (q.pairs ?? []).map((p) => `${field(p.left, 30)} → ${field(p.right, 30)}`).join('; ');
  return field(q.expectedAnswer, 80);
};
const questionLines = (qs: Q[], withKey: boolean) =>
  qs.slice(0, MAX_QUESTIONS).map((q) => `      Q${q.position + 1} [${q.type}, ${q.marks} mark(s)${q.topic ? `, #${field(q.topic, 40)}` : ''}] ${field(q.prompt, 110)}${withKey ? ` — answer: ${key(q)}` : ''}`).concat(qs.length > MAX_QUESTIONS ? [`      … ${qs.length - MAX_QUESTIONS} more`] : []);

/**
 * The staff member's exams for the assistant, by stage (draft, published, in library), retrieved by SQL scoped to the
 * caller: their own exams with details, results as aggregates only (no learner names), and for organizations and admins
 * the library (published admin exams with no course, the same set as GET /exams/templates) without other people's answer keys.
 * ponytail: exact scoped SQL with caps, like the rest of <platform>; embeddings only if exams outgrow the caps.
 */
export async function examLines(db: Db, user: Pick<AuthUser, 'id' | 'role'>): Promise<string[]> {
  if (user.role === 'student') return [];
  const library = user.role === 'organization' || user.role === 'admin';
  const own = await db
    .select({ e: exams, course: courses.title, lesson: courseLessons.title })
    .from(exams)
    .leftJoin(courses, eq(courses.id, exams.courseId))
    .leftJoin(courseLessons, eq(courseLessons.id, exams.lessonId))
    .where(eq(exams.ownerId, user.id))
    .orderBy(desc(exams.createdAt))
    .limit(MAX_EXAMS);
  const others = library
    ? await db
        .select({ e: exams, owner: users.displayName })
        .from(exams)
        .innerJoin(users, eq(users.id, exams.ownerId))
        .where(and(eq(exams.status, 'published'), eq(users.role, 'admin'), isNull(exams.courseId), ne(exams.ownerId, user.id)))
        .orderBy(desc(exams.publishedAt))
        .limit(MAX_LIBRARY)
    : [];
  const detailed = [...own.slice(0, DETAILED).map((r) => r.e.id), ...others.slice(0, LIBRARY_DETAILED).map((r) => r.e.id)];
  const allIds = [...own.map((r) => r.e.id), ...others.map((r) => r.e.id)];
  const [questions, counts, stats] = allIds.length
    ? await Promise.all([
        detailed.length ? db.select().from(examQuestions).where(inArray(examQuestions.examId, detailed)).orderBy(asc(examQuestions.position)) : [],
        db.select({ examId: examQuestions.examId, n: sql<number>`count(*)::int`, marks: sql<number>`coalesce(sum(${examQuestions.marks}), 0)::int` }).from(examQuestions).where(inArray(examQuestions.examId, allIds)).groupBy(examQuestions.examId),
        own.length
          ? db
              .select({
                examId: examAttempts.examId,
                students: sql<number>`count(distinct ${examAttempts.studentId})::int`,
                needsReview: sql<number>`(count(*) filter (where ${examAttempts.status} = 'graded' and ${examAttempts.needsReview}))::int`,
                avg: sql<number | null>`avg(${examAttempts.score} / nullif(${examAttempts.maxScore}, 0)) filter (where ${examAttempts.status} = 'graded')`.mapWith((v: string | null) => (v === null ? null : Number(v))),
              })
              .from(examAttempts)
              .where(inArray(examAttempts.examId, own.map((r) => r.e.id)))
              .groupBy(examAttempts.examId)
          : [],
      ])
    : [[], [], []];
  const count = (id: string) => counts.find((c) => c.examId === id) ?? { n: 0, marks: 0 };
  const qsOf = (id: string) => questions.filter((q) => q.examId === id);

  // An admin's published exams are the library organizations clone from.
  const stage = (e: typeof exams.$inferSelect) => (e.status === 'draft' ? 'draft' : user.role === 'admin' && !e.courseId ? 'in library' : 'published');
  const lines = [`Your exams (${own.length}${own.length === MAX_EXAMS ? '+, newest first' : ''}), by stage: draft = not visible to learners yet; published = learners can take it${user.role === 'admin' ? '; in library = organizations can clone it (an exam linked to a course is copied when the course is cloned)' : ''}:`];
  if (!own.length) lines.push('  (none)');
  for (const [i, { e, course, lesson }] of own.entries()) {
    const c = count(e.id);
    const s = stats.find((x) => x.examId === e.id);
    const facts = [
      course ? `course "${field(course, 80)}"${lesson ? `, lesson "${field(lesson, 80)}"` : ''}` : 'no course',
      `${c.n} question(s), ${c.marks} of ${e.totalMarks} marks used`,
      e.dueAt ? `due ${day(e.dueAt)}` : 'no deadline',
      e.timeLimitMinutes ? `${e.timeLimitMinutes} min limit` : 'no time limit',
      `${e.maxAttempts} attempt(s)`,
      course ? (e.recipients.length ? `${e.recipients.length} chosen learner(s)` : 'every course learner') : null,
      e.sourceExamId ? 'cloned from the library' : null,
      e.status === 'published' ? `${s?.students ?? 0} learner(s) took it${s?.avg == null ? '' : `, average ${Math.round(s.avg * 100)}%`}${s?.needsReview ? `, ${s.needsReview} attempt(s) to review` : ''}` : null,
    ].filter(Boolean);
    lines.push(`  - [${stage(e)}] "${field(e.title, 120)}" (${e.language}): ${facts.join('; ')}`);
    if (e.description) lines.push(`    description: ${field(e.description, 300)}`);
    if (i < DETAILED) lines.push(...questionLines(qsOf(e.id), true));
  }

  if (library) {
    lines.push(`Exam library: published platform exams ${user.role === 'organization' ? 'you can clone into your own draft (answer keys are visible only after cloning)' : 'by other admins'} (${others.length}):`);
    if (!others.length) lines.push('  (none)');
    for (const [i, { e, owner }] of others.entries()) {
      const c = count(e.id);
      lines.push(`  - [in library] "${field(e.title, 120)}" (${e.language}) by ${field(owner, 60)}: ${c.n} question(s), ${e.totalMarks} marks${e.description ? `; ${field(e.description, 200)}` : ''}`);
      if (i < LIBRARY_DETAILED) lines.push(...questionLines(qsOf(e.id), false));
    }
  }
  return lines;
}
