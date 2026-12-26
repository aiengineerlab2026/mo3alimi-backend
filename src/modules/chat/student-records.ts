import { canTeach } from '../courses/course-access.js';
import { and, asc, count, desc, eq, inArray, or, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { examAttempts, exams, classCourses, classes, classStudents, courseMembers, courses, courseLessons, exerciseAnswers, exerciseAssignments, exerciseQuestions, exercises, learningResults, learningSessions, teachingParts, users } from '../../db/schema.js';
import { evaluationText, loadEvaluations } from './lesson-evaluations.js';
import { neutralizeCatalog } from './teacher-catalog.js';
import { courseProgress, type ProgressFact } from './progress-blocks.js';

const MAX_LEARNERS = 200;
const MAX_RESULTS = 3000;
const BLOCK_CHARS = 24_000;

export interface Roster {
  /** userId → tag ("S1"); the model only ever sees tags, never names. */
  tags: Map<string, string>;
  names: Map<string, string>; // tag → display name
}

const clip = (s: string, max: number) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return neutralizeCatalog(t.length <= max ? t : `${t.slice(0, max)}…`);
};
const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/**
 * The learners of this owner's courses, retrieved by SQL scoped to the owner: progress, per-part results, answers and
 * the tutor's notes. Learners are named only by tag in the text; `roster` maps tags back to names for display.
 * ponytail: exact SQL retrieval of every learner (capped) instead of vector search; add embeddings when rosters
 * outgrow BLOCK_CHARS.
 */
export async function loadStudentRecords(db: Db, ownerId: string): Promise<{ text: string; roster: Roster; progress: ProgressFact[] }> {
  const roster: Roster = { tags: new Map(), names: new Map() };
  const progress: ProgressFact[] = [];
  const members = await db
    .select({ courseId: courses.id, courseTitle: courses.title, userId: users.id, displayName: users.displayName, joinedAt: courseMembers.createdAt })
    .from(courseMembers)
    .innerJoin(courses, eq(courses.id, courseMembers.courseId))
    .innerJoin(users, eq(users.id, courseMembers.userId))
    .where(canTeach(ownerId))
    .orderBy(asc(courseMembers.createdAt))
    .limit(MAX_LEARNERS);
  // An organization's classes: their students are its learners even before a course is assigned.
  const classRows = await db
    .select({ classId: classes.id, className: classes.name, userId: users.id, displayName: users.displayName, status: classStudents.status })
    .from(classes)
    .leftJoin(classStudents, eq(classStudents.classId, classes.id))
    .leftJoin(users, eq(users.id, classStudents.studentId))
    .where(eq(classes.organizationId, ownerId))
    .orderBy(asc(classes.name))
    .limit(MAX_LEARNERS);
  const tagOf = (userId: string, displayName: string) => {
    if (!roster.tags.has(userId)) {
      const tag = `S${roster.tags.size + 1}`;
      roster.tags.set(userId, tag);
      roster.names.set(tag, displayName);
    }
    return roster.tags.get(userId) ?? '?';
  };
  for (const m of members) tagOf(m.userId, m.displayName);
  for (const r of classRows) if (r.userId && r.displayName) tagOf(r.userId, r.displayName);
  if (!members.length && !classRows.length) return { text: '<students>\n(no learners yet)\n</students>', roster, progress };

  const courseIds = [...new Set(members.map((m) => m.courseId))];
  const [sessions, lessons] = await Promise.all([
    db
      .select({ id: learningSessions.id, courseId: learningSessions.courseId, userId: learningSessions.userId, lessonId: learningSessions.lessonId, partIndex: learningSessions.partIndex, status: learningSessions.status, memory: learningSessions.memory, updatedAt: learningSessions.updatedAt })
      .from(learningSessions)
      .innerJoin(courses, eq(courses.id, learningSessions.courseId))
      .where(and(canTeach(ownerId), eq(learningSessions.kind, 'student'), inArray(learningSessions.courseId, courseIds))),
    db
      .select({ id: courseLessons.id, courseId: courseLessons.courseId, title: courseLessons.title, parts: count(teachingParts.id) })
      .from(courseLessons)
      .leftJoin(teachingParts, eq(teachingParts.lessonId, courseLessons.id))
      .where(inArray(courseLessons.courseId, courseIds))
      .groupBy(courseLessons.id)
      .orderBy(asc(courseLessons.position)),
  ]);
  const partRows = sessions.length
    ? await db.select({ lessonId: teachingParts.lessonId, position: teachingParts.position, title: teachingParts.title }).from(teachingParts).where(inArray(teachingParts.lessonId, [...new Set(sessions.map((x) => x.lessonId))])).orderBy(asc(teachingParts.position))
    : [];
  const partName = (lessonId: string, index: number) => {
    const t = partRows.filter((r) => r.lessonId === lessonId)[index]?.title;
    return `part ${index + 1}${t ? ` "${clip(t, 80)}"` : ''}`;
  };
  const results = sessions.length
    ? await db
        .select()
        .from(learningResults)
        .where(inArray(learningResults.sessionId, sessions.map((s) => s.id)))
        .orderBy(desc(learningResults.updatedAt))
        .limit(MAX_RESULTS)
    : [];

  const evals = await loadEvaluations(db, sessions.map((s) => s.id));
  const lines: string[] = [];
  if (classRows.length) {
    const assigned = await db
      .select({ classId: classCourses.classId, title: courses.title })
      .from(classCourses)
      .innerJoin(courses, eq(courses.id, classCourses.courseId))
      .where(inArray(classCourses.classId, [...new Set(classRows.map((r) => r.classId))]));
    lines.push('Classes');
    for (const id of [...new Set(classRows.map((r) => r.classId))]) {
      const rows = classRows.filter((r) => r.classId === id && r.userId);
      const titles = assigned.filter((a) => a.classId === id).map((a) => `"${clip(a.title, 80)}"`);
      lines.push(
        `- "${clip(classRows.find((r) => r.classId === id)?.className ?? '', 80)}": students ${rows.length ? rows.map((r) => `[${roster.tags.get(r.userId ?? '') ?? '?'}]${r.status === 'pending' ? ' (invited)' : ''}`).join(', ') : 'none'}; courses ${titles.length ? titles.join(', ') : 'none'}`,
      );
    }
  }
  for (const courseId of courseIds) {
    const inCourse = members.filter((m) => m.courseId === courseId);
    const secs = lessons.filter((s) => s.courseId === courseId);
    lines.push(`Course "${clip(inCourse[0]?.courseTitle ?? '', 120)}" (${inCourse.length} learner${inCourse.length === 1 ? '' : 's'}, ${secs.length} lessons)`);
    for (const m of inCourse) {
      const tag = roster.tags.get(m.userId) ?? '?';
      const s = sessions.find((x) => x.courseId === courseId && x.userId === m.userId);
      const pr = courseProgress(secs, s);
      progress.push({ course: (inCourse[0]?.courseTitle ?? '').slice(0, 160), ...pr, tag, learner: m.displayName.slice(0, 80) });
      const prText = `progress ${pr.percent}% (${pr.done} of ${pr.total} parts done)`;
      if (!s) {
        lines.push(`- [${tag}] joined ${m.joinedAt.toISOString().slice(0, 10)}, ${prText}, not started`);
        continue;
      }
      const at = secs.findIndex((x) => x.id === s.lessonId);
      lines.push(
        `- [${tag}] ${prText}; ${s.status === 'finished' ? 'finished the course' : `on lesson ${at + 1} of ${secs.length} "${clip(secs[at]?.title ?? '', 80)}", ${partName(s.lessonId, s.partIndex)}`}; last active ${s.updatedAt.toISOString().slice(0, 10)}`,
      );
      const mine = results.filter((r) => r.sessionId === s.id);
      const where = (r: { lessonId: string; partIndex: number }) => `lesson ${secs.findIndex((x) => x.id === r.lessonId) + 1} part ${r.partIndex + 1}`;
      if (mine.length) {
        const tally = (c: string) => mine.filter((r) => r.comprehension === c).length;
        lines.push(
          `  parts: ${mine.length} done; understood ${tally('understood')}, self-reported ${tally('self_reported')}, partial ${tally('partial')}, confused ${tally('confused')}, incorrect ${tally('incorrect')}, skipped ${mine.filter((r) => r.skipped).length}; questions asked ${mine.reduce((n, r) => n + r.asks, 0)}`,
        );
        const hard = mine.filter((r) => r.comprehension === 'confused' || r.comprehension === 'incorrect' || r.attempts >= 2).slice(0, 5);
        if (hard.length) lines.push(`  struggled with: ${hard.map((r) => `${where(r)} "${clip(r.partTitle, 60)}" (${r.comprehension ?? 'unjudged'}, ${r.attempts} re-explanations)`).join('; ')}`);
        for (const r of mine.filter((x) => x.answer).slice(0, 5)) lines.push(`  answered ${where(r)} "${clip(r.partTitle, 60)}": «${clip(r.answer ?? '', 160)}» → ${r.correct === null ? (r.comprehension ?? 'unjudged') : r.correct ? 'correct' : 'incorrect'}`);
      }
      const graded = evaluationText(evals, s.id, secs, clip);
      if (graded) lines.push(`  lesson evaluations: ${graded}`);
      const miscon = list(s.memory.misconceptions).slice(-5);
      if (miscon.length) lines.push(`  tutor notes, misconceptions: ${miscon.map((x) => clip(x, 100)).join('; ')}`);
    }
  }
  // Exercises and tests on courses this owner teaches (whoever on the staff set them): each learner's progress,
  // score and the questions they missed (learners only by tag; answer keys never included).
  const ex = await db
    .select({ assignmentId: exerciseAssignments.id, title: exercises.title, exerciseId: exercises.id, courseTitle: courses.title, studentId: exerciseAssignments.studentId, status: exerciseAssignments.status, score: exerciseAssignments.score, firstScore: exerciseAssignments.firstScore, kind: exercises.kind, lessonTitle: courseLessons.title, answered: exerciseAssignments.currentIndex, completedAt: exerciseAssignments.completedAt, total: sql<number>`(select count(*)::int from ${exerciseQuestions} q where q.exercise_id = ${exercises.id})` })
    .from(exerciseAssignments)
    .innerJoin(exercises, eq(exercises.id, exerciseAssignments.exerciseId))
    .innerJoin(courses, eq(courses.id, exercises.courseId))
    .leftJoin(courseLessons, eq(courseLessons.id, exercises.lessonId))
    .where(or(eq(exercises.ownerId, ownerId), canTeach(ownerId)))
    .orderBy(desc(exercises.createdAt))
    .limit(MAX_RESULTS);
  const mine = ex.filter((r) => roster.tags.has(r.studentId));
  const missed = mine.length
    ? await db
        .select({ assignmentId: exerciseAnswers.assignmentId, position: exerciseAnswers.position, score: exerciseAnswers.score, skipped: exerciseAnswers.skipped, prompt: exerciseQuestions.prompt })
        .from(exerciseAnswers)
        .innerJoin(exerciseAssignments, eq(exerciseAssignments.id, exerciseAnswers.assignmentId))
        .innerJoin(exerciseQuestions, and(eq(exerciseQuestions.exerciseId, exerciseAssignments.exerciseId), eq(exerciseQuestions.position, exerciseAnswers.position)))
        .where(and(inArray(exerciseAnswers.assignmentId, mine.map((r) => r.assignmentId)), sql`${exerciseAnswers.score} < 0.5`))
        .orderBy(asc(exerciseAnswers.position))
        .limit(MAX_RESULTS)
    : [];
  if (mine.length) {
    lines.push('Exercises and tests');
    for (const id of [...new Set(mine.map((r) => r.exerciseId))]) {
      const rows = mine.filter((r) => r.exerciseId === id);
      const done = rows.filter((r) => r.status === 'completed');
      const avg = done.length ? ` (class average ${Math.round((done.reduce((n, r) => n + (r.score ?? 0), 0) / done.length) * 100)}%, ${done.length}/${rows.length} completed)` : '';
      const imp = rows[0]?.kind === 'improvement' ? `, improvement exercise for lesson "${clip(rows[0].lessonTitle ?? '', 80)}"` : '';
      lines.push(`- "${clip(rows[0]?.title ?? '', 100)}" in "${clip(rows[0]?.courseTitle ?? '', 80)}"${imp}, ${rows[0]?.total ?? 0} questions${avg}`);
      for (const r of rows) {
        const tag = roster.tags.get(r.studentId) ?? '?';
        const state = r.status === 'completed' ? `completed ${r.completedAt?.toISOString().slice(0, 10) ?? ''}, score ${Math.round((r.score ?? 0) * 100)}% with help, ${Math.round((r.firstScore ?? 0) * 100)}% at the first try` : r.status === 'assigned' ? 'not started' : `${r.answered}/${r.total} answered`;
        const wrong = missed.filter((m) => m.assignmentId === r.assignmentId).slice(0, 5);
        lines.push(`  [${tag}] ${state}${wrong.length ? `; missed ${wrong.map((m) => `Q${m.position + 1} "${clip(m.prompt, 70)}"${m.skipped ? ' (skipped)' : ''}`).join('; ')}` : ''}`);
      }
    }
  }
  // Exams this owner wrote: each learner's first graded attempt (the one evaluation uses) and the attempt count.
  const tries = await db
    .select({ examId: exams.id, title: exams.title, studentId: examAttempts.studentId, number: examAttempts.number, status: examAttempts.status, score: examAttempts.score, max: examAttempts.maxScore, needsReview: examAttempts.needsReview })
    .from(examAttempts)
    .innerJoin(exams, eq(exams.id, examAttempts.examId))
    .where(eq(exams.ownerId, ownerId))
    .orderBy(asc(examAttempts.number))
    .limit(MAX_RESULTS);
  const examRows = tries.filter((t) => roster.tags.has(t.studentId));
  if (examRows.length) {
    lines.push('Exams (first graded attempt per learner)');
    for (const id of [...new Set(examRows.map((r) => r.examId))]) {
      const rows = examRows.filter((r) => r.examId === id);
      const per = [...new Set(rows.map((r) => r.studentId))].map((sid) => {
        const own = rows.filter((r) => r.studentId === sid);
        const first = own.find((r) => r.status === 'graded');
        return `[${roster.tags.get(sid) ?? '?'}] ${first ? `${first.score ?? 0}/${first.max}${first.needsReview ? ' (needs review)' : ''}` : 'not graded yet'}${own.length > 1 ? `, ${own.length} attempts` : ''}`;
      });
      lines.push(`- "${clip(rows[0]?.title ?? '', 100)}": ${per.join('; ')}`);
    }
  }
  let text = lines.join('\n');
  if (text.length > BLOCK_CHARS) text = `${text.slice(0, BLOCK_CHARS)}\n…`;
  return { text: `<students>\n${text}\n</students>`, roster, progress };
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Replaces learners' names in the teacher's text with their tags before it is sent to the model. */
export function toTags(text: string, roster: Roster): string {
  const pairs: [string, string][] = [];
  const firsts = new Map<string, string[]>();
  for (const [tag, name] of roster.names) {
    const n = name.trim();
    if (n.length >= 2) pairs.push([n, tag]);
    const first = n.split(/\s+/)[0] ?? '';
    if (first.length >= 2 && first !== n) firsts.set(first.toLowerCase(), [...(firsts.get(first.toLowerCase()) ?? []), tag]);
  }
  // A first name stands for one learner only when no one else shares it.
  for (const [first, tags] of firsts) if (tags.length === 1 && !pairs.some(([n]) => n.toLowerCase() === first)) pairs.push([first, tags[0] ?? '']);
  pairs.sort((a, b) => b[0].length - a[0].length);
  let out = text;
  for (const [name, tag] of pairs) out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escape(name)}(?![\\p{L}\\p{N}])`, 'giu'), `[${tag}]`);
  return out;
}

/** Turns tags in the model's reply back into names. Streaming: holds back a tag cut at the end of a chunk. */
export function tagReader(roster: Roster) {
  let held = '';
  const swap = (s: string) => s.replace(/\[S(\d{1,4})\]/g, (m, n: string) => roster.names.get(`S${n}`) ?? m);
  return {
    push(chunk: string) {
      const all = held + chunk;
      const cut = /\[S?\d{0,4}$/.exec(all);
      held = cut ? cut[0] : '';
      return swap(cut ? all.slice(0, cut.index) : all);
    },
    flush() {
      const rest = swap(held);
      held = '';
      return rest;
    },
  };
}
