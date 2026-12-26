import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { classCourses, classes, classStudents, courseMembers, courses, courseStaff, exerciseAnswers, exerciseAssignments, exerciseQuestions, exercises, users } from '../src/db/schema.js';
import { loadStudentRecords } from '../src/modules/chat/student-records.js';
import { must } from '../src/shared/http/errors.js';
import { createUser, db, resetDbBeforeEach } from './helpers.js';

resetDbBeforeEach();

const idOf = async (u: string) => must((await db.select({ id: users.id }).from(users).where(eq(users.username, u)))[0]).id;

describe('student records for the assistant', () => {
  it('gives an organization its classes and test results by tag, never names or answer keys, and nothing of another organization', async () => {
    await createUser('organization', 'organization1');
    await createUser('organization', 'organization2');
    await createUser('teacher', 'teacher1');
    await createUser('student', 'student1', { displayName: 'Lina Haddad' });
    await createUser('student', 'student2', { displayName: 'Omar Said' });
    const [sc, sc2, t1, s1, s2] = await Promise.all(['organization1', 'organization2', 'teacher1', 'student1', 'student2'].map(idOf));
    const [course] = await db.insert(courses).values({ ownerId: must(sc), title: 'Algebra', language: 'en' }).returning();
    const [cls] = await db.insert(classes).values({ organizationId: must(sc), name: 'Grade 7 B' }).returning();
    await db.insert(classStudents).values([{ classId: must(cls).id, studentId: must(s1), status: 'active' }, { classId: must(cls).id, studentId: must(s2), status: 'pending' }]);
    await db.insert(classCourses).values({ classId: must(cls).id, courseId: must(course).id });
    await db.insert(courseMembers).values({ courseId: must(course).id, userId: must(s1), classId: must(cls).id });
    // A test set by the organization's teacher (assigned to the course) on the organization's course.
    await db.insert(courseStaff).values({ courseId: must(course).id, userId: must(t1), role: 'teacher' });
    const [ex] = await db.insert(exercises).values({ ownerId: must(t1), courseId: must(course).id, title: 'Unit test', description: 'x', status: 'assigned' }).returning();
    await db.insert(exerciseQuestions).values([
      { exerciseId: must(ex).id, position: 0, type: 'short_answer', prompt: 'Solve 2x = 6', expectedAnswer: 'SECRET-KEY-3' },
      { exerciseId: must(ex).id, position: 1, type: 'short_answer', prompt: 'Solve x + 1 = 2', expectedAnswer: 'SECRET-KEY-1' },
    ]);
    const [a] = await db.insert(exerciseAssignments).values({ exerciseId: must(ex).id, studentId: must(s1), status: 'completed', score: 0.5, completedAt: new Date() }).returning();
    await db.insert(exerciseAnswers).values([
      { assignmentId: must(a).id, position: 0, answer: '4', score: 0 },
      { assignmentId: must(a).id, position: 1, answer: '1', score: 1 },
    ]);

    const { text, roster } = await loadStudentRecords(db, must(sc));
    expect(text).toContain('"Grade 7 B": students [S1], [S2] (invited); courses "Algebra"');
    expect(text).toContain('"Unit test" in "Algebra", 2 questions (class average 50%, 1/1 completed)');
    expect(text).toContain('[S1] completed');
    expect(text).toContain('missed Q1 "Solve 2x = 6"');
    expect(text).not.toContain('Solve x + 1 = 2'); // answered correctly
    expect(text).not.toMatch(/Lina|Omar|SECRET-KEY/);
    expect(roster.names.get('S1')).toBe('Lina Haddad');

    // The teacher who set it sees the results too; another organization sees nothing.
    expect((await loadStudentRecords(db, must(t1))).text).toContain('missed Q1');
    expect((await loadStudentRecords(db, must(sc2))).text).toContain('(no learners yet)');
  });
});
