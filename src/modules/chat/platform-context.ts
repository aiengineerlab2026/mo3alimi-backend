import { and, asc, count, desc, eq, inArray, isNotNull, ne, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { examAttempts, exams, classCourses, classes, classStudents, courseMembers, courses, courseLessons, courseStaff, exerciseAnswers, exerciseAssignments, exerciseQuestions, exercises, learningResults, learningSessions, organizationTeachers, teachingParts, users } from '../../db/schema.js';
import { evaluationText, loadEvaluations } from './lesson-evaluations.js';
import { currentRating } from '../courses/evaluation.js';
import type { AuthUser } from '../../shared/http/access.js';
import { discoverable } from '../courses/course-access.js';
import { neutralizeCatalog } from './teacher-catalog.js';
import { courseProgress, type ProgressFact } from './progress-blocks.js';
import { examLines } from './exam-context.js';
import { examMember, takeableExam } from '../exams/exam-access.js';

const MAX_COURSES = 60;
const MAX_PEOPLE = 100;

const field = (s: string, max: number) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return neutralizeCatalog(t.length <= max ? t : `${t.slice(0, max)}…`);
};
const PUBLISHER: Record<string, string> = { admin: 'platform admin', organization: 'organization', teacher: 'teacher' };

/**
 * What the assistant may know about the platform around this user, retrieved by SQL scoped to the caller:
 * published courses they may discover (with publishers), their organization links, and a student's own progress. Only adults (teachers, organizations) are
 * named; learners appear only in <students> under tags. No ids, emails or usernames.
 * ponytail: exact scoped SQL with caps instead of vector search; a directory is structured data, embeddings add
 * nothing until it outgrows the caps.
 */
export async function loadPlatformContext(db: Db, user: Pick<AuthUser, 'id' | 'role'>, progress: ProgressFact[] = []): Promise<string> {
  const lines: string[] = [];
  // No name or contact details: learners include minors and this goes to the AI provider.
  const [me] = await db.select({ createdAt: users.createdAt }).from(users).where(eq(users.id, user.id)).limit(1);
  lines.push(`Your account: ${user.role}, member since ${me?.createdAt.toISOString().slice(0, 10) ?? 'unknown'}`);

  // Published courses this role may discover: the same rule as Explore.
  const published = await db
    .select({ id: courses.id, title: courses.title, language: courses.language, description: courses.description, owner: users.displayName, ownerRole: users.role })
    .from(courses)
    .innerJoin(users, eq(users.id, courses.ownerId))
    .where(and(discoverable(user.role), ne(courses.ownerId, user.id)))
    .orderBy(desc(courses.updatedAt))
    .limit(MAX_COURSES);
  const learners = published.length
    ? await db.select({ courseId: courseMembers.courseId, n: count() }).from(courseMembers).where(inArray(courseMembers.courseId, published.map((c) => c.id))).groupBy(courseMembers.courseId)
    : [];
  lines.push(`${user.role === 'organization' ? 'Published courses you may preview and duplicate' : 'Published courses on the platform'} (${published.length}${published.length === MAX_COURSES ? '+' : ''}):`);
  if (!published.length) lines.push('  (none)');
  for (const c of published) {
    const who = `${field(c.owner, 60)} (${PUBLISHER[c.ownerRole] ?? 'publisher'})`;
    const n = learners.find((l) => l.courseId === c.id)?.n ?? 0;
    lines.push(`  - ${field(c.title, 120) || 'Untitled course'} (${field(c.language, 8)}) by ${who}, ${n} learner(s)${c.description ? `: ${field(c.description, 140)}` : ''}`);
  }

  if (user.role === 'organization') {
    const [me] = await db.select({ name: users.displayName }).from(users).where(eq(users.id, user.id)).limit(1);
    const teachers = await db
      .select({ id: users.id, name: users.displayName, status: organizationTeachers.status })
      .from(organizationTeachers)
      .innerJoin(users, eq(users.id, organizationTeachers.teacherId))
      .where(eq(organizationTeachers.organizationId, user.id))
      .orderBy(asc(users.displayName))
      .limit(MAX_PEOPLE);
    // Only this organization's own courses: what each of its teachers was assigned.
    const staff = teachers.length
      ? await db
          .select({ userId: courseStaff.userId, role: courseStaff.role, title: courses.title })
          .from(courseStaff)
          .innerJoin(courses, eq(courses.id, courseStaff.courseId))
          .where(and(eq(courses.ownerId, user.id), inArray(courseStaff.userId, teachers.map((t) => t.id))))
      : [];
    lines.push(`Your organization: ${field(me?.name ?? '', 80)}`, 'Teachers linked to your organization:');
    if (!teachers.length) lines.push('  (none yet)');
    for (const t of teachers) {
      const mine = staff.filter((s) => s.userId === t.id).map((s) => `${field(s.title, 80)} (${s.role})`);
      lines.push(`  - ${field(t.name, 60)}${t.status === 'pending' ? ' (invitation pending)' : ''}: ${mine.length ? mine.join(', ') : 'no courses assigned'}`);
    }
  } else if (user.role === 'teacher') {
    const organizations = await db
      .select({ name: users.displayName, status: organizationTeachers.status })
      .from(organizationTeachers)
      .innerJoin(users, eq(users.id, organizationTeachers.organizationId))
      .where(eq(organizationTeachers.teacherId, user.id))
      .limit(MAX_PEOPLE);
    lines.push('Your organizations:');
    if (!organizations.length) lines.push('  (none)');
    for (const s of organizations) lines.push(`  - ${field(s.name, 80)}${s.status === 'pending' ? ' (invitation pending)' : ''}`);
  } else if (user.role === 'student') {
    lines.push(...(await learnerLines(db, user.id, progress)));
  } else {
    // admin
    const organizations = await db
      .select({ name: users.displayName, teachers: sql<number>`(select count(*)::int from ${organizationTeachers} where ${organizationTeachers.organizationId} = ${users.id} and ${organizationTeachers.status} = 'active')` })
      .from(users)
      .where(and(eq(users.role, 'organization'), eq(users.disabled, false)))
      .orderBy(asc(users.displayName))
      .limit(MAX_PEOPLE);
    const totals = await db.select({ role: users.role, n: count() }).from(users).where(eq(users.disabled, false)).groupBy(users.role);
    lines.push(`Accounts: ${totals.map((t) => `${t.n} ${t.role}(s)`).join(', ') || 'none'}`, 'Organizations:');
    if (!organizations.length) lines.push('  (none)');
    for (const s of organizations) lines.push(`  - ${field(s.name, 80)}: ${s.teachers} teacher(s)`);
  }
  lines.push(...(await examLines(db, user)));
  // Staff can take courses too: their own learning, same as a learner's, when they joined any course.
  if (user.role !== 'student') {
    const [joined] = await db.select({ id: courseMembers.courseId }).from(courseMembers).where(eq(courseMembers.userId, user.id)).limit(1);
    if (joined) lines.push('Courses you are taking yourself, as a learner (your own progress, not your learners\'):', ...(await learnerLines(db, user.id, progress)));
  }
  return `<platform>\n${lines.join('\n')}\n</platform>`;
}

const MAX_EXERCISES = 40;
const pct = (n: number | null) => `${Math.round((n ?? 0) * 100)}%`;

/**
 * A learner's own records, every query scoped to their id: courses (with publisher) and progress, organizations and
 * classes, tutor notes, and exercises/tests. Open exercises show no questions; finished ones show only the missed
 * questions with the learner's answer and the feedback they already saw. Answer keys and rubrics are never read.
 */
async function learnerLines(db: Db, userId: string, progress: ProgressFact[]): Promise<string[]> {
  const lines: string[] = [];
  const mine = await db
    .select({ courseId: courses.id, title: courses.title, certificate: courses.certificate, owner: users.displayName, ownerRole: users.role, viaClass: courseMembers.classId, sessionId: learningSessions.id, status: learningSessions.status, lessonId: learningSessions.lessonId, partIndex: learningSessions.partIndex, memory: learningSessions.memory, updatedAt: learningSessions.updatedAt })
    .from(courseMembers)
    .innerJoin(courses, eq(courses.id, courseMembers.courseId))
    .innerJoin(users, eq(users.id, courses.ownerId))
    .leftJoin(learningSessions, and(eq(learningSessions.courseId, courses.id), eq(learningSessions.userId, userId), eq(learningSessions.kind, 'student')))
    .where(eq(courseMembers.userId, userId))
    .limit(MAX_COURSES);
  const ids = [...new Set(mine.map((m) => m.courseId))];
  const sessionIds = mine.flatMap((m) => (m.sessionId ? [m.sessionId] : []));
  const [secs, results, myClasses, assigned, evals] = await Promise.all([
    // Part counts by join + group (a correlated subquery here would resolve an unqualified "id" to the part's own id).
    ids.length
      ? db
          .select({ id: courseLessons.id, courseId: courseLessons.courseId, title: courseLessons.title, dueAt: courseLessons.dueAt, parts: count(teachingParts.id) })
          .from(courseLessons)
          .leftJoin(teachingParts, eq(teachingParts.lessonId, courseLessons.id))
          .where(inArray(courseLessons.courseId, ids))
          .groupBy(courseLessons.id)
          .orderBy(asc(courseLessons.position))
      : [],
    sessionIds.length ? db.select({ sessionId: learningResults.sessionId, lessonId: learningResults.lessonId, partIndex: learningResults.partIndex, partTitle: learningResults.partTitle, comprehension: learningResults.comprehension, skipped: learningResults.skipped, correct: learningResults.correct }).from(learningResults).where(inArray(learningResults.sessionId, sessionIds)) : [],
    db
      .select({ id: classes.id, name: classes.name, organization: users.displayName, status: classStudents.status })
      .from(classStudents)
      .innerJoin(classes, eq(classes.id, classStudents.classId))
      .innerJoin(users, eq(users.id, classes.organizationId))
      .where(eq(classStudents.studentId, userId))
      .orderBy(asc(users.displayName), asc(classes.name))
      .limit(MAX_PEOPLE),
    db
      .select({ classId: classCourses.classId, title: courses.title })
      .from(classCourses)
      .innerJoin(classStudents, and(eq(classStudents.classId, classCourses.classId), eq(classStudents.studentId, userId)))
      .innerJoin(courses, eq(courses.id, classCourses.courseId)),
    loadEvaluations(db, sessionIds),
  ]);

  // The part each learner is on, by name, so the assistant can say "part 3 "Title"" and not a bare number.
  const currentLessons = mine.flatMap((m) => (m.lessonId ? [m.lessonId] : []));
  const partRows = currentLessons.length ? await db.select({ lessonId: teachingParts.lessonId, position: teachingParts.position, title: teachingParts.title }).from(teachingParts).where(inArray(teachingParts.lessonId, currentLessons)).orderBy(asc(teachingParts.position)) : [];
  const partName = (lessonId: string | null, index: number) => {
    const t = partRows.filter((r) => r.lessonId === lessonId)[index]?.title;
    return `part ${index + 1}${t ? ` "${field(t, 80)}"` : ''}`;
  };

  lines.push('Your organizations and classes:');
  if (!myClasses.length) lines.push('  (none)');
  for (const org of [...new Set(myClasses.map((c) => c.organization))]) {
    const inOrg = myClasses.filter((c) => c.organization === org);
    lines.push(`  - ${field(org, 80)} (organization)`);
    for (const c of inOrg) {
      const titles = assigned.filter((a) => a.classId === c.id).map((a) => `"${field(a.title, 80)}"`);
      lines.push(`    - class "${field(c.name, 80)}"${c.status === 'pending' ? ' (invitation pending: accept it on your home page or in My classes to get its courses)' : ''}; courses: ${titles.length ? titles.join(', ') : 'none yet'}`);
    }
  }

  lines.push('Your courses and progress:');
  if (!ids.length) lines.push('  (not enrolled in any course yet)');
  for (const id of ids) {
    const m = mine.find((x) => x.courseId === id && x.sessionId) ?? mine.find((x) => x.courseId === id);
    if (!m) continue;
    const inCourse = secs.filter((x) => x.courseId === id);
    const at = inCourse.findIndex((x) => x.id === m.lessonId);
    const state = !m.sessionId ? 'not started' : m.status === 'finished' ? 'finished' : `on lesson ${at + 1} of ${inCourse.length} "${field(inCourse[at]?.title ?? '', 80)}", ${partName(m.lessonId, m.partIndex ?? 0)}, last active ${m.updatedAt?.toISOString().slice(0, 10) ?? ''}`;
    const done = results.filter((r) => r.sessionId === m.sessionId);
    const hard = done.filter((r) => r.comprehension === 'confused' || r.comprehension === 'incorrect' || r.comprehension === 'partial').slice(0, 5);
    const by = `${field(m.owner, 60)} (${PUBLISHER[m.ownerRole] ?? 'publisher'})`;
    const { percent, done: partsDone, total } = courseProgress(inCourse, m.sessionId && m.lessonId ? { lessonId: m.lessonId, partIndex: m.partIndex ?? 0, status: m.status ?? 'active' } : null);
    progress.push({ course: m.title.slice(0, 160), percent, done: partsDone, total });
    lines.push(
      `  - ${field(m.title, 120)} by ${by}${m.viaClass ? ', through your class' : ''}: progress ${percent}% (${partsDone} of ${total} parts done); ${state}${done.length ? `; ${done.length} parts done, ${done.filter((r) => r.comprehension === 'understood').length} understood, ${done.filter((r) => r.skipped).length} skipped` : ''}${hard.length ? `; review: ${hard.map((r) => `lesson ${inCourse.findIndex((x) => x.id === r.lessonId) + 1} part ${r.partIndex + 1} "${field(r.partTitle, 60)}"`).join(', ')}` : ''}`,
    );
    const graded = m.sessionId ? evaluationText(evals, m.sessionId, inCourse, field) : '';
    if (graded) lines.push(`    lesson evaluations: ${graded}`);
    // Per question part of the unfinished lesson, so a single part can be evaluated too.
    const parts = m.status === 'active' ? done.filter((r) => r.lessonId === m.lessonId && r.correct !== null).sort((a, b) => a.partIndex - b.partIndex) : [];
    if (parts.length) lines.push(`    current lesson answers: ${parts.map((r) => `part ${r.partIndex + 1} "${field(r.partTitle, 60)}": ${r.correct ? 'correct' : 'incorrect'}`).join('; ')}`);
    const miscon = (Array.isArray(m.memory?.misconceptions) ? m.memory.misconceptions : []).filter((x): x is string => typeof x === 'string').slice(-3);
    if (miscon.length) lines.push(`    tutor notes: ${miscon.map((x) => field(x, 100)).join('; ')}`);
  }

  // Accomplishments: what the learner finished and earned, so "what have I achieved?" has a real answer.
  const finishedCourses = ids.flatMap((id) => {
    const m = mine.find((x) => x.courseId === id && x.status === 'finished');
    return m ? [m] : [];
  });
  const finishedLessons = evals.filter((e) => e.completedAt);
  const top = finishedLessons.filter((e) => currentRating(e) === 'excellent' || currentRating(e) === 'very_good').length;
  lines.push(
    `Your accomplishments: ${finishedCourses.length} of ${ids.length} course(s) finished, ${finishedLessons.length} lesson(s) finished${top ? ` (${top} rated excellent or very good)` : ''}.`,
    `  certificates earned: ${finishedCourses.filter((m) => m.certificate !== 'none').map((m) => field(m.title, 120)).join(', ') || 'none yet'}`,
  );

  lines.push(...(await deadlineLines(db, userId, ids, mine, secs)));

  const ex = await db
    .select({ id: exerciseAssignments.id, title: exercises.title, course: courses.title, status: exerciseAssignments.status, score: exerciseAssignments.score, answered: exerciseAssignments.currentIndex, completedAt: exerciseAssignments.completedAt, assignedAt: exerciseAssignments.createdAt, total: sql<number>`(select count(*)::int from ${exerciseQuestions} q where q.exercise_id = ${exercises.id})` })
    .from(exerciseAssignments)
    .innerJoin(exercises, eq(exercises.id, exerciseAssignments.exerciseId))
    .innerJoin(courses, eq(courses.id, exercises.courseId))
    .where(eq(exerciseAssignments.studentId, userId))
    .orderBy(desc(exerciseAssignments.createdAt))
    .limit(MAX_EXERCISES);
  const finished = ex.filter((r) => r.status === 'completed');
  // Only what the learner already saw after answering: their answer, its score and feedback (no answer key columns).
  const missed = finished.length
    ? await db
        .select({ assignmentId: exerciseAnswers.assignmentId, position: exerciseAnswers.position, answer: exerciseAnswers.answer, skipped: exerciseAnswers.skipped, feedback: exerciseAnswers.feedback, prompt: exerciseQuestions.prompt, options: exerciseQuestions.options })
        .from(exerciseAnswers)
        .innerJoin(exerciseAssignments, eq(exerciseAssignments.id, exerciseAnswers.assignmentId))
        .innerJoin(exerciseQuestions, and(eq(exerciseQuestions.exerciseId, exerciseAssignments.exerciseId), eq(exerciseQuestions.position, exerciseAnswers.position)))
        .where(and(eq(exerciseAssignments.studentId, userId), inArray(exerciseAnswers.assignmentId, finished.map((r) => r.id)), sql`${exerciseAnswers.score} < 0.5`))
        .orderBy(asc(exerciseAnswers.position))
        .limit(200)
    : [];
  lines.push(`Your exercises and tests${finished.length ? ` (average ${pct(finished.reduce((n, r) => n + (r.score ?? 0), 0) / finished.length)} over ${finished.length} finished)` : ''}:`);
  if (!ex.length) lines.push('  (none assigned yet)');
  for (const r of ex) {
    const head = `  - "${field(r.title, 100) || 'Exercise'}" in "${field(r.course, 80)}", ${r.total} questions, assigned ${r.assignedAt.toISOString().slice(0, 10)}`;
    if (r.status !== 'completed') {
      lines.push(`${head}: open, ${r.status === 'assigned' ? 'not started' : `${r.answered}/${r.total} answered`} (do not solve it)`);
      continue;
    }
    lines.push(`${head}: finished ${r.completedAt?.toISOString().slice(0, 10) ?? ''}, score ${pct(r.score)}`);
    for (const a of missed.filter((x) => x.assignmentId === r.id).slice(0, 5)) {
      const chosen = a.options?.find((o) => o.id === a.answer)?.text ?? a.answer ?? '';
      lines.push(`    missed Q${a.position + 1} "${field(a.prompt, 90)}": ${a.skipped ? 'skipped' : `answered «${field(chosen, 80)}»`}${a.feedback ? `; feedback: ${field(a.feedback, 160)}` : ''}`);
    }
  }

  // Own exam attempts, first attempt first: what the learner already saw on their results page, no keys.
  const tries = await db
    .select({ examId: exams.id, title: exams.title, number: examAttempts.number, status: examAttempts.status, score: examAttempts.score, max: examAttempts.maxScore, needsReview: examAttempts.needsReview })
    .from(examAttempts)
    .innerJoin(exams, eq(exams.id, examAttempts.examId))
    .where(eq(examAttempts.studentId, userId))
    .orderBy(desc(examAttempts.startedAt))
    .limit(MAX_EXERCISES);
  if (tries.length) {
    lines.push('Your exams (first attempt counts for evaluation):');
    for (const id of [...new Set(tries.map((t) => t.examId))]) {
      const mine = tries.filter((t) => t.examId === id).sort((a, b) => a.number - b.number);
      const shown = mine.map((t) => (t.status === 'graded' ? `attempt ${t.number}: ${t.score ?? 0}/${t.max}${t.needsReview ? ' (provisional, teacher review pending)' : ''}` : `attempt ${t.number}: ${t.status === 'in_progress' ? 'in progress (do not solve it)' : 'being graded'}`));
      lines.push(`  - "${field(mine[0]?.title ?? '', 100)}": ${shown.join('; ')}`);
    }
  }
  return lines;
}

const DAY = 86_400_000;
const MAX_DEADLINES = 20;

/**
 * Deadlines still ahead of the learner, soonest first, with today's date so the assistant can plan their day:
 * lessons not finished yet (their course position decides done) and exams they may still take. Overdue ones (up to 30
 * days) come first. Every query is scoped to the learner: their memberships and the exams they may take.
 */
async function deadlineLines(
  db: Db,
  userId: string,
  courseIds: string[],
  sessions: { courseId: string; title: string; sessionId: string | null; status: string | null; lessonId: string | null }[],
  lessons: { id: string; courseId: string; title: string; dueAt: Date | null }[],
): Promise<string[]> {
  const now = Date.now();
  const items: { at: Date; text: string }[] = [];
  for (const id of courseIds) {
    const m = sessions.find((x) => x.courseId === id && x.sessionId) ?? sessions.find((x) => x.courseId === id);
    if (!m || m.status === 'finished') continue;
    const inCourse = lessons.filter((l) => l.courseId === id);
    const here = inCourse.findIndex((l) => l.id === m.lessonId);
    inCourse.forEach((l, i) => {
      if (!l.dueAt || (m.sessionId && here >= 0 && i < here)) return; // already learned
      items.push({ at: l.dueAt, text: `finish lesson ${i + 1} "${field(l.title, 80)}" of course "${field(m.title, 80)}" (${i === here ? 'in progress' : 'not started'})` });
    });
  }
  const open = await db
    .select({ id: exams.id, title: exams.title, dueAt: exams.dueAt, course: courses.title })
    .from(exams)
    .leftJoin(courseMembers, examMember(userId))
    .leftJoin(courses, eq(courses.id, exams.courseId))
    .where(and(takeableExam(userId), isNotNull(exams.dueAt), sql`${exams.dueAt} > now() - interval '30 days'`, sql`not exists (select 1 from ${examAttempts} a where a.exam_id = ${exams.id} and a.student_id = ${userId} and a.status <> 'in_progress')`))
    .limit(MAX_DEADLINES);
  for (const e of open) if (e.dueAt) items.push({ at: e.dueAt, text: `take the exam "${field(e.title, 100)}"${e.course ? ` of course "${field(e.course, 80)}"` : ''}` });

  const today = new Date(now).toISOString().slice(0, 10);
  const when = (at: Date) => {
    const days = Math.round((Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()) - Date.parse(today)) / DAY);
    return days < 0 ? `overdue by ${-days} day(s)` : days === 0 ? 'due today' : days === 1 ? 'due tomorrow' : `in ${days} days`;
  };
  const shown = items.filter((x) => x.at.getTime() > now - 30 * DAY).sort((a, b) => a.at.getTime() - b.at.getTime()).slice(0, MAX_DEADLINES);
  const lines = [`Today is ${today} (${new Date(now).toLocaleDateString('en', { weekday: 'long', timeZone: 'UTC' })}, UTC). Your deadlines, soonest first:`];
  if (!shown.length) lines.push('  (no deadlines)');
  for (const x of shown) lines.push(`  - ${x.at.toISOString().slice(0, 16).replace('T', ' ')} UTC, ${when(x.at)}: ${x.text}`);
  return lines;
}

