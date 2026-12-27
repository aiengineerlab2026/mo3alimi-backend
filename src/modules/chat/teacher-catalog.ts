import { canTeach } from '../courses/course-access.js';
import { asc, desc, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { courses, courseLessons } from '../../db/schema.js';

const MAX_COURSES = 40;
const MAX_LESSONS = 80;
const TITLE = 120;
const DESC = 160;

export interface CatalogLesson {
  position: number;
  title: string;
  status: string;
}
export interface CatalogCourse {
  title: string;
  language: string;
  status: string;
  description: string;
  lessons: CatalogLesson[];
}

/** Keeps untrusted titles/descriptions from closing the catalog block. */
export const neutralizeCatalog = (s: string) => s.replace(/<\/?\s*(catalog|platform|students|excerpt|reference_documents|teacher_request|target_audience|course)/gi, '‹$1');

const clip = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, max)}…`);
const field = (s: string, max: number) => neutralizeCatalog(clip(s.replace(/\s+/g, ' ').trim(), max));

/** Compact, owner-scoped list for the teacher chat model. No ids, parts, keys or other users' data. */
export function formatTeacherCatalog(items: CatalogCourse[]): string {
  if (!items.length) return '<catalog>\n(none)\n</catalog>';
  const lines: string[] = [];
  let lessons = 0;
  for (const c of items.slice(0, MAX_COURSES)) {
    lines.push(`${field(c.title, TITLE) || 'Untitled course'} (${field(c.language, 8)}, ${field(c.status, 16)})`);
    const desc = field(c.description, DESC);
    if (desc) lines.push(`  ${desc}`);
    if (!c.lessons.length) lines.push('  (no lessons)');
    for (const s of c.lessons) {
      if (lessons >= MAX_LESSONS) {
        lines.push('  …');
        break;
      }
      lessons += 1;
      const n = Number.isFinite(s.position) ? s.position + 1 : lessons;
      lines.push(`  ${n}. ${field(s.title, TITLE) || 'Untitled lesson'} — ${field(s.status, 16)}`);
    }
  }
  return `<catalog>\n${lines.join('\n')}\n</catalog>`;
}

/** Only this teacher's courses. Filter is in SQL; never post-filter another owner's rows. */
export async function loadTeacherCatalog(db: Db, ownerId: string): Promise<CatalogCourse[]> {
  const rows = await db
    .select({
      courseId: courses.id,
      title: courses.title,
      language: courses.language,
      status: courses.status,
      description: courses.description,
      lessonId: courseLessons.id,
      lessonTitle: courseLessons.title,
      lessonStatus: courseLessons.status,
      lessonPosition: courseLessons.position,
    })
    .from(courses)
    .leftJoin(courseLessons, eq(courseLessons.courseId, courses.id))
    .where(canTeach(ownerId))
    .orderBy(desc(courses.updatedAt), asc(courseLessons.position))
    .limit(400);

  const byId = new Map<string, CatalogCourse>();
  const order: string[] = [];
  let lessonCount = 0;
  for (const r of rows) {
    let course = byId.get(r.courseId);
    if (!course) {
      if (order.length >= MAX_COURSES) continue;
      course = { title: r.title, language: r.language, status: r.status, description: r.description, lessons: [] };
      byId.set(r.courseId, course);
      order.push(r.courseId);
    }
    if (r.lessonId && r.lessonPosition != null && lessonCount < MAX_LESSONS) {
      lessonCount += 1;
      course.lessons.push({ position: r.lessonPosition, title: r.lessonTitle ?? '', status: r.lessonStatus ?? '' });
    }
  }
  return order.map((id) => byId.get(id)).filter((c): c is CatalogCourse => Boolean(c));
}
