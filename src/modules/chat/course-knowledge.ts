import { createHash } from 'node:crypto';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { courseLessons, courseMembers, courses, learningResults, learningSessions, partEmbeddings, teachingParts } from '../../db/schema.js';
import type { AiService } from '../ai/ai.service.js';
import { canTeach } from '../courses/course-access.js';

const MAX_COURSES = 40;
const MAX_OUTLINE_PARTS = 800;
const MAX_EMBED_PER_CHAT = 200;
const clean = (s: string, max: number) => s.replace(/\s+/g, ' ').trim().replace(/</g, '‹').slice(0, max);

export type ScopedCourse = { id: string; title: string; taking: boolean };

/**
 * The courses the assistant may draw on for this user, scoped in SQL: the ones they teach (owner or staff) and the
 * ones they joined as a learner. Nothing else is ever read below.
 */
export async function courseScope(db: Db, userId: string): Promise<ScopedCourse[]> {
  const [teaching, taking] = await Promise.all([
    db.select({ id: courses.id, title: courses.title }).from(courses).where(canTeach(userId)).limit(MAX_COURSES),
    db.select({ id: courses.id, title: courses.title }).from(courseMembers).innerJoin(courses, eq(courses.id, courseMembers.courseId)).where(eq(courseMembers.userId, userId)).limit(MAX_COURSES),
  ]);
  const out = new Map<string, ScopedCourse>();
  for (const c of teaching) out.set(c.id, { ...c, taking: false });
  for (const c of taking) out.set(c.id, { ...c, taking: true });
  return [...out.values()];
}

const RESULT: Record<string, string> = { understood: 'understood', self_reported: 'marked understood', partial: 'partly understood', not_understood: 'not understood', confused: 'not understood', incorrect: 'answered wrong', skipped: 'skipped' };

/** Every lesson and part title of the scoped courses, with the user's own result on each part of courses they take. */
export async function courseOutline(db: Db, userId: string, scope: ScopedCourse[]): Promise<string | null> {
  if (!scope.length) return null;
  const ids = scope.map((c) => c.id);
  const lessons = await db.select({ id: courseLessons.id, courseId: courseLessons.courseId, title: courseLessons.title }).from(courseLessons).where(inArray(courseLessons.courseId, ids)).orderBy(asc(courseLessons.position));
  const parts = lessons.length
    ? await db.select({ lessonId: teachingParts.lessonId, title: teachingParts.title, type: teachingParts.type }).from(teachingParts).where(inArray(teachingParts.lessonId, lessons.map((l) => l.id))).orderBy(asc(teachingParts.lessonId), asc(teachingParts.position)).limit(4000)
    : [];
  const taking = scope.filter((c) => c.taking).map((c) => c.id);
  const results = taking.length
    ? await db
        .select({ lessonId: learningResults.lessonId, partIndex: learningResults.partIndex, comprehension: learningResults.comprehension, skipped: learningResults.skipped, correct: learningResults.correct })
        .from(learningResults)
        .innerJoin(learningSessions, eq(learningSessions.id, learningResults.sessionId))
        .where(and(eq(learningSessions.userId, userId), eq(learningSessions.kind, 'student'), inArray(learningSessions.courseId, taking)))
    : [];
  const lines: string[] = [];
  let shown = 0;
  for (const c of scope) {
    lines.push(`Course "${clean(c.title, 120)}" (${c.taking ? 'you take it: your result on each part' : 'you teach it'}):`);
    const mine = lessons.filter((l) => l.courseId === c.id);
    if (!mine.length) lines.push('  (no lessons)');
    mine.forEach((l, li) => {
      const ps = parts.filter((p) => p.lessonId === l.id);
      lines.push(`  lesson ${li + 1} "${clean(l.title, 100)}" (${ps.length} parts, numbered 1 to ${ps.length} in lesson order):`);
      ps.forEach((p, pi) => {
        if (shown++ >= MAX_OUTLINE_PARTS) return;
        const r = c.taking ? results.find((x) => x.lessonId === l.id && x.partIndex === pi) : undefined;
        const how = !c.taking ? '' : !r ? ' — not reached yet' : ` — ${r.skipped ? 'skipped' : (RESULT[r.comprehension ?? ''] ?? 'seen')}${r.correct === null ? '' : r.correct ? ', question correct' : ', question wrong'}`;
        lines.push(`    part ${pi + 1}. ${clean(p.title, 90) || p.type}${how}`);
      });
    });
  }
  // ponytail: flat cap on part lines; summarise per lesson instead if outlines outgrow it
  if (shown > MAX_OUTLINE_PARTS) lines.push(`  … ${shown - MAX_OUTLINE_PARTS} more parts not listed`);
  return `<course_outline>\n${lines.join('\n')}\n</course_outline>`;
}

const hashOf = (title: string, content: string) => createHash('sha256').update(`${title}\n${content}`).digest('hex');

/**
 * RAG over lesson parts: the parts of the scoped courses nearest to the question. Parts are embedded on demand (new or
 * changed ones, bounded per chat) and the similarity search filters by these courses in the same SQL, before ranking.
 * Only titles and teaching text go in: never answer options, feedback or keys.
 */
export async function retrieveParts(db: Db, ai: Pick<AiService, 'embed' | 'embeddingModel'>, userId: string, scope: ScopedCourse[], query: string, k = 6): Promise<string | null> {
  const model = ai.embeddingModel();
  if (!scope.length || !model || !query.trim()) return null;
  const ids = scope.map((c) => c.id);
  const rows = await db
    .select({ id: teachingParts.id, courseId: courseLessons.courseId, title: teachingParts.title, content: teachingParts.content, hash: partEmbeddings.contentHash })
    .from(teachingParts)
    .innerJoin(courseLessons, eq(courseLessons.id, teachingParts.lessonId))
    .leftJoin(partEmbeddings, and(eq(partEmbeddings.partId, teachingParts.id), eq(partEmbeddings.embeddingModel, model)))
    .where(inArray(courseLessons.courseId, ids))
    .limit(4000);
  // ponytail: on-demand embedding, bounded per chat; move to a background job if first chats feel slow
  const stale = rows.filter((r) => r.hash !== hashOf(r.title, r.content) && (r.title || r.content)).slice(0, MAX_EMBED_PER_CHAT);
  if (stale.length) {
    const vecs = await ai.embed({ userId, feature: 'course_retrieval' }, stale.map((r) => `${r.title}\n${r.content}`.slice(0, 4000)), 'document');
    for (const [i, r] of stale.entries()) {
      const v = { courseId: r.courseId, embeddingModel: model, contentHash: hashOf(r.title, r.content), embedding: vecs[i] ?? [] };
      await db.insert(partEmbeddings).values({ partId: r.id, ...v }).onConflictDoUpdate({ target: partEmbeddings.partId, set: v });
    }
  }
  const [q] = await ai.embed({ userId, feature: 'course_retrieval' }, [query.slice(0, 4000)], 'query');
  const hits = await db.execute<{ course_id: string; lesson_title: string; lesson_n: number; part_n: number; title: string; content: string }>(sql`
    with scoped as materialized (
      select pe.part_id, pe.course_id, pe.embedding from ${partEmbeddings} pe
      where pe.embedding_model = ${model} and pe.course_id in (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})
    )
    select s.course_id, l.title as lesson_title,
      (select count(*)::int from ${courseLessons} l2 where l2.course_id = l.course_id and l2.position <= l.position) as lesson_n,
      (select count(*)::int from ${teachingParts} p2 where p2.lesson_id = p.lesson_id and p2.position <= p.position) as part_n, p.title, p.content
    from scoped s
    join ${teachingParts} p on p.id = s.part_id
    join ${courseLessons} l on l.id = p.lesson_id
    order by s.embedding operator(extensions.<=>) ${JSON.stringify(q ?? [])}::extensions.vector
    limit ${k}`);
  if (!hits.rows.length) return null;
  const title = (id: string) => clean(scope.find((c) => c.id === id)?.title ?? '', 120);
  return `<course_content>\n${hits.rows.map((h) => `[Course "${title(h.course_id)}", lesson ${h.lesson_n} "${clean(h.lesson_title, 100)}", part ${h.part_n} "${clean(h.title, 90)}"]\n${clean(h.content, 1500)}`).join('\n---\n')}\n</course_content>`;
}
