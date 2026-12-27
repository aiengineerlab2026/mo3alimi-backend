import { and, eq, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import { courseMembers, exams } from '../../db/schema.js';

/** Join condition: the learner's membership in the exam's course (left join, so course-less exams still match). */
export const examMember = (userId: string) => and(eq(courseMembers.courseId, exams.courseId), eq(courseMembers.userId, userId));

/** Published exams the learner may take: chosen by name, or every member of the exam's course when none were chosen. Needs the examMember left join. */
export const takeableExam = (userId: string): SQL =>
  and(
    eq(exams.status, 'published'),
    or(
      and(sql`${exams.recipients} @> ${JSON.stringify([userId])}::jsonb`, or(isNull(exams.courseId), isNotNull(courseMembers.userId))),
      and(sql`${exams.recipients} = '[]'::jsonb`, isNotNull(courseMembers.userId)),
    ),
  ) as SQL;
