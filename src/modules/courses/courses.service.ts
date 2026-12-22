import { createHash } from 'node:crypto';
import { and, asc, between, count, desc, eq, inArray, lt, or, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { Db } from '../../db/client.js';
import { courseDocuments, courses, courseSections, documentChunks, jobs, sectionReferences, teachingParts } from '../../db/schema.js';
import type { JobQueue } from '../../shared/jobs.js';
import { AppError, must } from '../../shared/http/errors.js';
import type { AiService } from '../ai/ai.service.js';
import {
  sectionPlanSchema,
  type createCourseBody,
  type putReferencesBody,
  type createPartBody,
  type createSectionBody,
  type SectionPlan,
  sectionDraftView,
  type SectionDraft,
  type updateCourseBody,
  type updatePartBody,
  type updateSectionBody,
} from './courses.schemas.js';
import { chunkText, detectKind, extractUnits, MAX_DOCUMENTS_PER_COURSE, MAX_UPLOAD_BYTES, type DocKind } from './references.js';
import { SECTION_GENERATION_GROUNDING_NONE, SECTION_GENERATION_SYSTEM_PROMPT, sectionGenerationUserContent } from './section-generation-prompts.js';

export const GENERATE_JOB = 'section.generate';
export const EXTRACT_JOB = 'document.extract';
const CONTEXT_BUDGET_CHARS = 120_000; // ~30k tokens of reference text per generation
const EXTRACT_TIMEOUT_MS = 90_000;
const notFound = () => new AppError(404, 'NOT_FOUND', 'Resource not found');

type Owner = { id: string };

/** Called after a draft is saved for a section whose teacher asked for an AI assessment (wired to the assessments module). */
export type DraftAcceptedHook = (owner: Owner, sectionId: string) => Promise<unknown>;

export function createCoursesService(db: Db, ai: AiService, queue: JobQueue, onAutoAssessment?: DraftAcceptedHook) {
  /* ───── scoped loaders: everything is filtered by owner in SQL; not owned ⇒ 404 ───── */

  async function ownCourse(owner: Owner, courseId: string) {
    const [c] = await db.select().from(courses).where(and(eq(courses.id, courseId), eq(courses.ownerId, owner.id))).limit(1);
    if (!c) throw notFound();
    return c;
  }

  async function ownSection(owner: Owner, sectionId: string) {
    const [row] = await db
      .select({ section: courseSections, course: courses })
      .from(courseSections)
      .innerJoin(courses, eq(courses.id, courseSections.courseId))
      .where(and(eq(courseSections.id, sectionId), eq(courses.ownerId, owner.id)))
      .limit(1);
    if (!row) throw notFound();
    return row;
  }

  async function ownPart(owner: Owner, partId: string) {
    const [row] = await db
      .select({ part: teachingParts, section: courseSections })
      .from(teachingParts)
      .innerJoin(courseSections, eq(courseSections.id, teachingParts.sectionId))
      .innerJoin(courses, eq(courses.id, courseSections.courseId))
      .where(and(eq(teachingParts.id, partId), eq(courses.ownerId, owner.id)))
      .limit(1);
    if (!row) throw notFound();
    return row;
  }

  const touchCourse = (courseId: string) => db.update(courses).set({ updatedAt: new Date() }).where(eq(courses.id, courseId));

  async function sectionWithCount(sectionId: string) {
    const [row] = await db
      .select({ s: courseSections, partCount: count(teachingParts.id) })
      .from(courseSections)
      .leftJoin(teachingParts, eq(teachingParts.sectionId, courseSections.id))
      .where(eq(courseSections.id, sectionId))
      .groupBy(courseSections.id);
    const r = must(row);
    const [job] =
      r.s.status === 'generating'
        ? await db.select({ phase: jobs.phase }).from(jobs).where(eq(jobs.targetId, sectionId)).orderBy(desc(jobs.createdAt)).limit(1)
        : [];
    return { ...r.s, status: r.s.status as 'draft' | 'generating' | 'review' | 'ready' | 'failed', partCount: r.partCount, references: await sectionRefs(sectionId), phase: job?.phase ?? null };
  }

  const sectionRefs = (sectionId: string) =>
    db
      .select({ documentId: sectionReferences.documentId, fromUnit: sectionReferences.fromUnit, toUnit: sectionReferences.toUnit })
      .from(sectionReferences)
      .where(eq(sectionReferences.sectionId, sectionId))
      .orderBy(asc(sectionReferences.createdAt));

  async function ownDocument(owner: Owner, documentId: string) {
    const [row] = await db
      .select({ doc: courseDocuments })
      .from(courseDocuments)
      .innerJoin(courses, eq(courses.id, courseDocuments.courseId))
      .where(and(eq(courseDocuments.id, documentId), eq(courses.ownerId, owner.id)))
      .limit(1);
    if (!row) throw notFound();
    return row.doc;
  }

  /** Every referenced document must belong to this course, be extracted, and contain the range. */
  async function validateRefs(courseId: string, refs: z.output<typeof putReferencesBody>['references']) {
    if (!refs.length) return;
    const docs = await db
      .select({ id: courseDocuments.id, status: courseDocuments.status, unitCount: courseDocuments.unitCount })
      .from(courseDocuments)
      .where(and(eq(courseDocuments.courseId, courseId), inArray(courseDocuments.id, refs.map((r) => r.documentId))));
    for (const r of refs) {
      const d = docs.find((x) => x.id === r.documentId);
      if (!d) throw new AppError(404, 'NOT_FOUND', 'Reference document not found');
      if (d.status !== 'ready') throw new AppError(409, 'DOCUMENT_NOT_READY', 'A reference document is still processing or failed');
      if (r.toUnit > d.unitCount) throw new AppError(422, 'RANGE_OUT_OF_BOUNDS', `The selected range goes past the end of the document (${d.unitCount})`);
    }
  }

  const modeFor = (refs: unknown[], requested: string | undefined, current = 'general') =>
    !refs.length ? 'general' : (requested ?? (current === 'general' ? 'references_and_general' : current));

  /** Rewrites positions 0..n-1 in the given order; ids must be exactly the current set. */
  async function applyOrder(table: typeof courseSections | typeof teachingParts, current: string[], ids: string[]) {
    if (ids.length !== current.length || new Set(ids).size !== ids.length || ids.some((x) => !current.includes(x))) {
      throw new AppError(400, 'VALIDATION_ERROR', 'The order must list every item exactly once');
    }
    await db.transaction(async (tx) => {
      for (const [i, id] of ids.entries()) await tx.update(table).set({ position: i }).where(eq(table.id, id));
    });
  }

  async function listParts(sectionId: string) {
    return db.select().from(teachingParts).where(eq(teachingParts.sectionId, sectionId)).orderBy(asc(teachingParts.position));
  }

  return {
    /** For other modules: the owner's section with its course and parts; not owned ⇒ 404. */
    async ownedSection(owner: Owner, sectionId: string) {
      const { section, course } = await ownSection(owner, sectionId);
      return { section, course, parts: await listParts(section.id) };
    },

    /** For other modules: the owner's course; not owned ⇒ 404. */
    ownedCourse: (owner: Owner, courseId: string) => ownCourse(owner, courseId),

    /* ───── courses ───── */

    async listCourses(owner: Owner, limit: number, cursor?: string) {
      // Cursor = "<createdAt ISO>|<id>" of the last item; stable keyset pagination.
      let after: { at: Date; id: string } | null = null;
      if (cursor) {
        const [at, id] = Buffer.from(cursor, 'base64url').toString().split('|');
        if (!at || !id || Number.isNaN(Date.parse(at))) throw new AppError(400, 'VALIDATION_ERROR', 'Invalid cursor');
        after = { at: new Date(at), id };
      }
      const rows = await db
        .select({ c: courses, sectionCount: count(courseSections.id) })
        .from(courses)
        .leftJoin(courseSections, eq(courseSections.courseId, courses.id))
        .where(and(eq(courses.ownerId, owner.id), after ? or(lt(courses.createdAt, after.at), and(eq(courses.createdAt, after.at), lt(courses.id, after.id))) : undefined))
        .groupBy(courses.id)
        .orderBy(desc(courses.createdAt), desc(courses.id))
        .limit(limit + 1);
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        items: page.map((r) => ({ ...r.c, language: r.c.language as 'ar' | 'en', sectionCount: r.sectionCount })),
        nextCursor: rows.length > limit && last ? Buffer.from(`${last.c.createdAt.toISOString()}|${last.c.id}`).toString('base64url') : null,
      };
    },

    async createCourse(owner: Owner, input: z.output<typeof createCourseBody>) {
      const [c] = await db.insert(courses).values({ ownerId: owner.id, title: input.title, language: input.language, description: input.description }).returning();
      return { ...must(c), language: input.language, sectionCount: 0 };
    },

    async getCourse(owner: Owner, courseId: string) {
      const c = await ownCourse(owner, courseId);
      const sections = await db
        .select({ s: courseSections, partCount: count(teachingParts.id) })
        .from(courseSections)
        .leftJoin(teachingParts, eq(teachingParts.sectionId, courseSections.id))
        .where(eq(courseSections.courseId, c.id))
        .groupBy(courseSections.id)
        .orderBy(asc(courseSections.position));
      const refs = sections.length
        ? await db.select().from(sectionReferences).where(inArray(sectionReferences.sectionId, sections.map((r) => r.s.id))).orderBy(asc(sectionReferences.createdAt))
        : [];
      return {
        course: { ...c, language: c.language as 'ar' | 'en', sectionCount: sections.length },
        sections: sections.map((r) => ({
          ...r.s,
          status: r.s.status as 'draft' | 'generating' | 'review' | 'ready' | 'failed',
          partCount: r.partCount,
          references: refs.filter((x) => x.sectionId === r.s.id).map((x) => ({ documentId: x.documentId, fromUnit: x.fromUnit, toUnit: x.toUnit })),
        })),
      };
    },

    async updateCourse(owner: Owner, courseId: string, input: z.output<typeof updateCourseBody>) {
      await ownCourse(owner, courseId);
      await db
        .update(courses)
        .set({ ...(input.title !== undefined && { title: input.title }), ...(input.language && { language: input.language }), ...(input.description !== undefined && { description: input.description }), updatedAt: new Date() })
        .where(eq(courses.id, courseId));
      return (await this.getCourse(owner, courseId)).course;
    },

    async deleteCourse(owner: Owner, courseId: string) {
      await ownCourse(owner, courseId);
      await db.delete(courses).where(eq(courses.id, courseId));
    },

    /* ───── sections ───── */

    async createSection(owner: Owner, courseId: string, input: z.output<typeof createSectionBody>) {
      const c = await ownCourse(owner, courseId);
      await validateRefs(c.id, input.references);
      const id = await db.transaction(async (tx) => {
        const [{ n } = { n: 0 }] = await tx.select({ n: count() }).from(courseSections).where(eq(courseSections.courseId, c.id));
        const [s] = await tx
          .insert(courseSections)
          .values({ courseId: c.id, position: n, title: input.title, targetAudience: input.targetAudience, description: input.description, sourceMode: modeFor(input.references, input.sourceMode), autoAssessment: input.autoAssessment })
          .returning({ id: courseSections.id });
        const sid = must(s).id;
        if (input.references.length) await tx.insert(sectionReferences).values(input.references.map((r) => ({ sectionId: sid, documentId: r.documentId, fromUnit: r.fromUnit, toUnit: r.toUnit })));
        return sid;
      });
      await touchCourse(c.id);
      return sectionWithCount(id);
    },

    /** Narration audio for text the teacher previews in their own section (quota and per-course cache apply). */
    async speech(owner: Owner, sectionId: string, text: string) {
      const { course } = await ownSection(owner, sectionId);
      return ai.speech({ userId: owner.id, feature: 'narration' }, course.id, text);
    },

    async getSection(owner: Owner, sectionId: string) {
      const { section } = await ownSection(owner, sectionId);
      return { section: await sectionWithCount(section.id), parts: (await listParts(section.id)).map(asPart), draft: readDraft(section.draftPlan) };
    },

    /** Replaces the saved parts with the reviewed draft. */
    async acceptDraft(owner: Owner, sectionId: string) {
      const { section } = await ownSection(owner, sectionId);
      if (section.status !== 'review' || !section.draftPlan) throw new AppError(409, 'NO_DRAFT', 'There is no draft to save');
      await savePlan(section.id, readDraft(section.draftPlan) as SectionDraft, section.title);
      await touchCourse(section.courseId);
      if (section.autoAssessment && onAutoAssessment) {
        // One-shot: cleared only once the assessment is queued, so a failure (e.g. quota) retries on the next save.
        await onAutoAssessment(owner, section.id);
        await db.update(courseSections).set({ autoAssessment: false }).where(eq(courseSections.id, section.id));
      }
      return this.getSection(owner, section.id);
    },

    async updateDraft(owner: Owner, sectionId: string, plan: SectionDraft) {
      const { section } = await ownSection(owner, sectionId);
      if (section.status !== 'review' || !section.draftPlan) throw new AppError(409, 'NO_DRAFT', 'There is no draft to save');
      await db.update(courseSections).set({ draftPlan: plan, updatedAt: new Date() }).where(eq(courseSections.id, section.id));
      return this.getSection(owner, sectionId);
    },

    async discardDraft(owner: Owner, sectionId: string) {
      const { section } = await ownSection(owner, sectionId);
      if (section.status !== 'review') throw new AppError(409, 'NO_DRAFT', 'There is no draft to discard');
      const [{ n } = { n: 0 }] = await db.select({ n: count() }).from(teachingParts).where(eq(teachingParts.sectionId, section.id));
      await db
        .update(courseSections)
        .set({ draftPlan: null, status: n > 0 ? 'ready' : 'draft', updatedAt: new Date() })
        .where(eq(courseSections.id, section.id));
      return this.getSection(owner, section.id);
    },

    async updateSection(owner: Owner, sectionId: string, input: z.output<typeof updateSectionBody>) {
      const { section } = await ownSection(owner, sectionId);
      if (section.status === 'generating') throw new AppError(409, 'SECTION_GENERATING', 'This section is being generated');
      await db
        .update(courseSections)
        .set({
          ...(input.title !== undefined && { title: input.title }),
          ...(input.targetAudience !== undefined && { targetAudience: input.targetAudience }),
          ...(input.description !== undefined && { description: input.description }),
          ...(input.summary !== undefined && { summary: input.summary }),
          updatedAt: new Date(),
        })
        .where(eq(courseSections.id, section.id));
      await touchCourse(section.courseId);
      return sectionWithCount(section.id);
    },

    async deleteSection(owner: Owner, sectionId: string) {
      const { section } = await ownSection(owner, sectionId);
      await db.transaction(async (tx) => {
        await tx.delete(courseSections).where(eq(courseSections.id, section.id));
        await tx
          .update(courseSections)
          .set({ position: sql`${courseSections.position} - 1` })
          .where(and(eq(courseSections.courseId, section.courseId), sql`${courseSections.position} > ${section.position}`));
      });
      await touchCourse(section.courseId);
    },

    async duplicateSection(owner: Owner, sectionId: string) {
      const { section } = await ownSection(owner, sectionId);
      if (section.status === 'generating') throw new AppError(409, 'SECTION_GENERATING', 'This section is being generated');
      const parts = await listParts(section.id);
      const copyId = await db.transaction(async (tx) => {
        const [{ n } = { n: 0 }] = await tx.select({ n: count() }).from(courseSections).where(eq(courseSections.courseId, section.courseId));
        const [copy] = await tx.insert(courseSections).values({ ...withoutIdentity(section), position: n }).returning({ id: courseSections.id });
        const newId = must(copy).id;
        if (parts.length) await tx.insert(teachingParts).values(parts.map((p) => ({ ...withoutIdentity(p), sectionId: newId })));
        const refs = await tx.select().from(sectionReferences).where(eq(sectionReferences.sectionId, section.id));
        if (refs.length) await tx.insert(sectionReferences).values(refs.map((r) => ({ sectionId: newId, documentId: r.documentId, fromUnit: r.fromUnit, toUnit: r.toUnit })));
        return newId;
      });
      await touchCourse(section.courseId);
      return sectionWithCount(copyId);
    },

    async reorderSections(owner: Owner, courseId: string, ids: string[]) {
      const c = await ownCourse(owner, courseId);
      const current = await db.select({ id: courseSections.id }).from(courseSections).where(eq(courseSections.courseId, c.id));
      await applyOrder(courseSections, current.map((r) => r.id), ids);
      await touchCourse(c.id);
    },

    /** Enqueues generation and returns the job. Idempotent per (teacher, Idempotency-Key) and per running section. */
    async requestGeneration(owner: Owner, sectionId: string, idempotencyKey?: string) {
      const { section } = await ownSection(owner, sectionId);
      if (idempotencyKey) {
        const [prior] = await db.select().from(jobs).where(and(eq(jobs.ownerId, owner.id), eq(jobs.idempotencyKey, idempotencyKey))).limit(1);
        if (prior) {
          if (prior.targetId !== section.id) throw new AppError(409, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was used for another request');
          return asJob(prior);
        }
      }
      if (section.status === 'generating') {
        const [running] = await db.select().from(jobs).where(and(eq(jobs.targetId, section.id), inArray(jobs.status, ['queued', 'running']))).orderBy(desc(jobs.createdAt)).limit(1);
        if (running) return asJob(running);
      }
      // Without reference documents the teacher must say what to teach.
      if (section.description.trim().length < 10 && !(await sectionRefs(section.id)).length) {
        throw new AppError(422, 'SECTION_NEEDS_TOPIC', 'Describe what this section should teach before generating it');
      }
      const job = await db.transaction(async (tx) => {
        const [j] = await tx.insert(jobs).values({ kind: GENERATE_JOB, ownerId: owner.id, targetId: section.id, idempotencyKey: idempotencyKey ?? null }).returning();
        await tx.update(courseSections).set({ status: 'generating', lastError: null, updatedAt: new Date() }).where(eq(courseSections.id, section.id));
        return must(j);
      });
      await queue.send(GENERATE_JOB, { id: job.id });
      return asJob(job);
    },

    async getJob(owner: Owner, jobId: string) {
      const [j] = await db.select().from(jobs).where(and(eq(jobs.id, jobId), eq(jobs.ownerId, owner.id))).limit(1);
      if (!j) throw notFound();
      return asJob(j);
    },

    /** Background worker. Re-checks that the job's actor still owns the section; the LLM is never called inside a transaction. */
    async runGeneration(jobId: string) {
      const [job] = await db.select().from(jobs).where(eq(jobs.id, jobId)).limit(1);
      if (!job || job.status === 'succeeded' || job.status === 'cancelled') return;
      await db.update(jobs).set({ status: 'running', attempts: sql`${jobs.attempts} + 1`, updatedAt: new Date() }).where(eq(jobs.id, job.id));
      let sectionId: string | null = null;
      try {
        const { section, course } = await ownSection({ id: job.ownerId }, job.targetId);
        sectionId = section.id;
        const refs = await refsWithDocs(section.id, course.id);
        let grounding: Grounding = { prompt: SECTION_GENERATION_GROUNDING_NONE, labels: new Map(), warning: null };
        if (refs.length) {
          await setPhase(job.id, 'indexing');
          await indexRanges(job.ownerId, course.id, refs);
          await setPhase(job.id, 'generating');
          grounding = await buildGrounding(job.ownerId, course.id, section, refs);
        } else {
          await setPhase(job.id, 'generating');
        }
        const plan = await ai.generateObject(
          { userId: job.ownerId, feature: 'section_generation' },
          {
            system: SECTION_GENERATION_SYSTEM_PROMPT,
            messages: [
              {
                role: 'user',
                content: sectionGenerationUserContent({
                  language: course.language,
                  courseTitle: course.title,
                  courseDescription: course.description,
                  sectionTitle: section.title,
                  targetAudience: section.targetAudience,
                  teacherRequest: section.description,
                  groundingPrompt: grounding.prompt,
                }),
              },
            ],
            temperature: 0.4,
            // Vocalised Arabic narration costs more tokens; too small a budget truncates the JSON.
            maxOutputTokens: course.language === 'ar' ? 20_000 : 12_000,
          },
          sectionPlanSchema,
        );
        // Saved parts stay untouched until the teacher reviews and accepts the draft.
        await db
          .update(courseSections)
          .set({ draftPlan: toDraft(plan, grounding), status: 'review', lastError: null, updatedAt: new Date() })
          .where(eq(courseSections.id, section.id));
        await db.update(jobs).set({ status: 'succeeded', errorCode: null, updatedAt: new Date() }).where(eq(jobs.id, job.id));
      } catch (e) {
        const code = e instanceof AppError ? e.code : 'INTERNAL_ERROR';
        await db.update(jobs).set({ status: 'failed', errorCode: code, updatedAt: new Date() }).where(eq(jobs.id, job.id));
        if (sectionId) await db.update(courseSections).set({ status: 'failed', lastError: code, updatedAt: new Date() }).where(eq(courseSections.id, sectionId));
        if (!(e instanceof AppError)) throw e; // unexpected: let pg-boss record and retry
      }
    },

    /* ───── reference documents ───── */

    async listDocuments(owner: Owner, courseId: string) {
      const c = await ownCourse(owner, courseId);
      const rows = await db.select(docColumns).from(courseDocuments).where(eq(courseDocuments.courseId, c.id)).orderBy(desc(courseDocuments.createdAt)).limit(MAX_DOCUMENTS_PER_COURSE);
      return rows.map(asDocument);
    },

    /** Stores the upload privately until the extraction job has read it; the same file twice in one course is reused. */
    async uploadDocument(owner: Owner, courseId: string, rawName: string, buf: Buffer) {
      const c = await ownCourse(owner, courseId);
      if (!buf.length) throw new AppError(422, 'EMPTY_FILE', 'The file is empty');
      if (buf.length > MAX_UPLOAD_BYTES) throw new AppError(413, 'FILE_TOO_LARGE', 'Files are limited to 20 MB');
      const fileName = sanitizeFileName(rawName);
      const kind = detectKind(buf, fileName);
      const sha256 = createHash('sha256').update(buf).digest('hex');
      const [dup] = await db.select(docColumns).from(courseDocuments).where(and(eq(courseDocuments.courseId, c.id), eq(courseDocuments.sha256, sha256), inArray(courseDocuments.status, ['processing', 'ready']))).limit(1);
      if (dup) return asDocument(dup);
      const [{ n } = { n: 0 }] = await db.select({ n: count() }).from(courseDocuments).where(eq(courseDocuments.courseId, c.id));
      if (n >= MAX_DOCUMENTS_PER_COURSE) throw new AppError(422, 'TOO_MANY_DOCUMENTS', `A course can have up to ${MAX_DOCUMENTS_PER_COURSE} reference documents`);
      const [d] = await db.insert(courseDocuments).values({ courseId: c.id, uploadedBy: owner.id, fileName, kind, sizeBytes: buf.length, sha256, content: buf }).returning(docColumns);
      await queue.send(EXTRACT_JOB, { id: must(d).id });
      return asDocument(must(d));
    },

    async deleteDocument(owner: Owner, documentId: string) {
      const doc = await ownDocument(owner, documentId);
      await db.transaction(async (tx) => {
        const affected = tx.select({ id: sectionReferences.sectionId }).from(sectionReferences).where(eq(sectionReferences.documentId, doc.id));
        await tx.update(courseSections).set({ needsReview: sql`${courseSections.generatedAt} is not null`, updatedAt: new Date() }).where(inArray(courseSections.id, affected));
        await tx.delete(courseDocuments).where(eq(courseDocuments.id, doc.id)); // cascades chunks and section references
      });
    },

    /** Background worker: extracts text per unit, then drops the raw bytes. Parse failures are final (no retry). */
    async runExtraction(documentId: string) {
      const [doc] = await db.select().from(courseDocuments).where(eq(courseDocuments.id, documentId)).limit(1);
      if (!doc || doc.status !== 'processing' || !doc.content) return;
      try {
        // ponytail: in-process parsing with a timeout; move to an isolated worker if untrusted volume grows.
        const out = await Promise.race([
          extractUnits(doc.kind as DocKind, doc.content),
          new Promise<never>((_, reject) => {
            setTimeout(() => {
              reject(new AppError(422, 'EXTRACTION_TIMEOUT', 'Reading this document took too long'));
            }, EXTRACT_TIMEOUT_MS).unref();
          }),
        ]);
        await db
          .update(courseDocuments)
          .set({ status: 'ready', units: out.units, unitLabels: out.labels, unitCount: out.units.length, flagged: out.flagged, content: null, errorCode: null, updatedAt: new Date() })
          .where(eq(courseDocuments.id, doc.id));
      } catch (e) {
        const code = e instanceof AppError ? e.code : 'UNREADABLE_FILE';
        await db.update(courseDocuments).set({ status: 'failed', errorCode: code, content: null, updatedAt: new Date() }).where(eq(courseDocuments.id, doc.id));
      }
    },

    /** Replaces a section's references. Changing sources of generated content marks it for review. */
    async setReferences(owner: Owner, sectionId: string, input: z.output<typeof putReferencesBody>) {
      const { section } = await ownSection(owner, sectionId);
      if (section.status === 'generating') throw new AppError(409, 'SECTION_GENERATING', 'This section is being generated');
      await validateRefs(section.courseId, input.references);
      const before = JSON.stringify(await sectionRefs(section.id));
      const sourceMode = modeFor(input.references, input.sourceMode, section.sourceMode);
      await db.transaction(async (tx) => {
        await tx.delete(sectionReferences).where(eq(sectionReferences.sectionId, section.id));
        if (input.references.length) await tx.insert(sectionReferences).values(input.references.map((r) => ({ sectionId: section.id, documentId: r.documentId, fromUnit: r.fromUnit, toUnit: r.toUnit })));
        const after = JSON.stringify(await tx.select({ documentId: sectionReferences.documentId, fromUnit: sectionReferences.fromUnit, toUnit: sectionReferences.toUnit }).from(sectionReferences).where(eq(sectionReferences.sectionId, section.id)).orderBy(asc(sectionReferences.createdAt)));
        const changed = after !== before || sourceMode !== section.sourceMode;
        await tx
          .update(courseSections)
          .set({ sourceMode, ...(changed && section.generatedAt && { needsReview: true }), updatedAt: new Date() })
          .where(eq(courseSections.id, section.id));
      });
      return sectionWithCount(section.id);
    },

    /* ───── parts ───── */

    async createPart(owner: Owner, sectionId: string, input: z.output<typeof createPartBody>) {
      const { section } = await ownSection(owner, sectionId);
      const parts = await listParts(section.id);
      const position = Math.min(input.position ?? parts.length, parts.length);
      const id = await db.transaction(async (tx) => {
        await tx
          .update(teachingParts)
          .set({ position: sql`${teachingParts.position} + 1` })
          .where(and(eq(teachingParts.sectionId, section.id), sql`${teachingParts.position} >= ${position}`));
        const [p] = await tx.insert(teachingParts).values({ ...partValues(input), type: input.type, sectionId: section.id, position }).returning({ id: teachingParts.id });
        return must(p).id;
      });
      return asPart(must((await listParts(section.id)).find((p) => p.id === id)));
    },

    async updatePart(owner: Owner, partId: string, input: z.output<typeof updatePartBody>) {
      const { part } = await ownPart(owner, partId);
      const [p] = await db
        .update(teachingParts)
        .set({ ...partValues(input), ...(input.type && { type: input.type }), updatedAt: new Date() })
        .where(eq(teachingParts.id, part.id))
        .returning();
      return asPart(must(p));
    },

    async deletePart(owner: Owner, partId: string) {
      const { part } = await ownPart(owner, partId);
      await db.transaction(async (tx) => {
        await tx.delete(teachingParts).where(eq(teachingParts.id, part.id));
        await tx
          .update(teachingParts)
          .set({ position: sql`${teachingParts.position} - 1` })
          .where(and(eq(teachingParts.sectionId, part.sectionId), sql`${teachingParts.position} > ${part.position}`));
      });
    },

    async duplicatePart(owner: Owner, partId: string) {
      const { part } = await ownPart(owner, partId);
      const rest = withoutIdentity(part);
      const id = await db.transaction(async (tx) => {
        await tx
          .update(teachingParts)
          .set({ position: sql`${teachingParts.position} + 1` })
          .where(and(eq(teachingParts.sectionId, part.sectionId), sql`${teachingParts.position} > ${part.position}`));
        const [p] = await tx.insert(teachingParts).values({ ...rest, position: part.position + 1, approved: false }).returning({ id: teachingParts.id });
        return must(p).id;
      });
      return asPart(must((await listParts(part.sectionId)).find((p) => p.id === id)));
    },

    async reorderParts(owner: Owner, sectionId: string, ids: string[]) {
      const { section } = await ownSection(owner, sectionId);
      await applyOrder(teachingParts, (await listParts(section.id)).map((p) => p.id), ids);
    },

    async approveSection(owner: Owner, sectionId: string) {
      const { section } = await ownSection(owner, sectionId);
      await db.update(teachingParts).set({ approved: true, updatedAt: new Date() }).where(eq(teachingParts.sectionId, section.id));
      return this.getSection(owner, section.id);
    },
  };

  async function setPhase(jobId: string, phase: 'indexing' | 'generating') {
    await db.update(jobs).set({ phase, updatedAt: new Date() }).where(eq(jobs.id, jobId));
  }

  async function refsWithDocs(sectionId: string, courseId: string) {
    const rows = await db
      .select({ ref: sectionReferences, fileName: courseDocuments.fileName, units: courseDocuments.units, labels: courseDocuments.unitLabels, status: courseDocuments.status })
      .from(sectionReferences)
      .innerJoin(courseDocuments, and(eq(courseDocuments.id, sectionReferences.documentId), eq(courseDocuments.courseId, courseId)))
      .where(eq(sectionReferences.sectionId, sectionId))
      .orderBy(asc(sectionReferences.createdAt));
    if (rows.some((r) => r.status !== 'ready' || !r.units)) throw new AppError(409, 'DOCUMENT_NOT_READY', 'A reference document is not ready');
    return rows.map((r) => ({ ...r.ref, fileName: r.fileName, units: r.units ?? [], labels: r.labels }));
  }
  type Ref = Awaited<ReturnType<typeof refsWithDocs>>[number];

  /** Embeds only units inside the selected ranges that have no chunks for the current embedding model yet. */
  async function indexRanges(userId: string, courseId: string, refs: Ref[]) {
    const model = ai.embeddingModel();
    const pending: { documentId: string; unit: number; chunkIndex: number; content: string }[] = [];
    for (const r of refs) {
      const done = await db
        .selectDistinct({ unit: documentChunks.unit })
        .from(documentChunks)
        .where(and(eq(documentChunks.documentId, r.documentId), eq(documentChunks.embeddingModel, model), between(documentChunks.unit, r.fromUnit, r.toUnit)));
      const have = new Set(done.map((d) => d.unit));
      for (let unit = r.fromUnit; unit <= r.toUnit; unit++) {
        if (have.has(unit)) continue;
        chunkText(r.units[unit - 1] ?? '').forEach((content, chunkIndex) => pending.push({ documentId: r.documentId, unit, chunkIndex, content }));
      }
    }
    if (!pending.length) return;
    const vectors = await ai.embed({ userId, feature: 'reference_indexing' }, pending.map((p) => p.content), 'document');
    for (let i = 0; i < pending.length; i += 200) {
      await db
        .insert(documentChunks)
        .values(pending.slice(i, i + 200).map((p, j) => ({ ...p, courseId, embeddingModel: model, embedding: must(vectors[i + j]) })))
        .onConflictDoNothing();
    }
  }

  /**
   * Builds the reference block for the prompt. If the whole selected range fits the budget it is sent
   * in order; otherwise the most relevant chunks are retrieved, filtered by course + document + range
   * inside the query (exact search over the filtered set, never post-filtering a global top-k).
   */
  async function buildGrounding(userId: string, courseId: string, section: typeof courseSections.$inferSelect, refs: Ref[]): Promise<Grounding> {
    type Block = { documentId: string; unit: number; text: string };
    let blocks: Block[] = refs.flatMap((r) => r.units.slice(r.fromUnit - 1, r.toUnit).map((text, i) => ({ documentId: r.documentId, unit: r.fromUnit + i, text })));
    let warning: string | null = null;
    if (blocks.reduce((n, b) => n + b.text.length, 0) > CONTEXT_BUDGET_CHARS) {
      warning = 'CONTEXT_TRUNCATED';
      const [q] = await ai.embed({ userId, feature: 'reference_retrieval' }, [`${section.description}\n${section.targetAudience}`.slice(0, 4000)], 'query');
      const inRange = or(...refs.map((r) => and(eq(documentChunks.documentId, r.documentId), between(documentChunks.unit, r.fromUnit, r.toUnit))));
      const rows = await db.execute<{ document_id: string; unit: number; chunk_index: number; content: string }>(sql`
        with scoped as materialized (
          select ${documentChunks.documentId} as document_id, ${documentChunks.unit} as unit, ${documentChunks.chunkIndex} as chunk_index,
                 ${documentChunks.content} as content, ${documentChunks.embedding} as embedding
          from ${documentChunks}
          where ${documentChunks.courseId} = ${courseId} and ${documentChunks.embeddingModel} = ${ai.embeddingModel()} and ${inRange}
        )
        select document_id, unit, chunk_index, content from scoped
        order by embedding operator(extensions.<=>) ${JSON.stringify(must(q))}::extensions.vector
        limit 400`);
      const picked: (Block & { chunk: number })[] = [];
      let used = 0;
      for (const r of rows.rows) {
        if (used + r.content.length > CONTEXT_BUDGET_CHARS) break;
        used += r.content.length;
        picked.push({ documentId: r.document_id, unit: r.unit, chunk: r.chunk_index, text: r.content });
      }
      const order = new Map(refs.map((r, i) => [r.documentId, i]));
      blocks = picked.sort((a, b) => (order.get(a.documentId) ?? 0) - (order.get(b.documentId) ?? 0) || a.unit - b.unit || a.chunk - b.chunk);
    }
    const labels = new Map<string, string>();
    const byId = new Map(refs.map((r) => [r.documentId, r]));
    const excerpts = blocks.map((b, i) => {
      const r = must(byId.get(b.documentId));
      const where = r.labels ? (r.labels[b.unit - 1] ?? `#${b.unit}`) : String(b.unit);
      const source = `${r.fileName} · ${where}`;
      labels.set(`R${i + 1}`, source);
      return `<excerpt id="R${i + 1}" source="${escapeAttr(source)}">\n${neutralizeTags(b.text)}\n</excerpt>`;
    });
    const mode = section.sourceMode === 'references_only' ? 'references_only' : 'references_and_general';
    return { prompt: `<reference_documents>\n${excerpts.join('\n')}\n</reference_documents>\n<source_mode>${mode}</source_mode>`, labels, warning };
  }

  /** Replaces the section's parts with a reviewed draft, in one short transaction. */
  async function savePlan(sectionId: string, plan: SectionDraft, teacherTitle: string) {
    await db.transaction(async (tx) => {
      await tx.delete(teachingParts).where(eq(teachingParts.sectionId, sectionId));
      await tx.insert(teachingParts).values(
        plan.parts.map((p, i) => ({
          sectionId,
          position: i,
          type: p.type,
          title: p.title,
          content: p.content,
          narration: p.narration,
          question: p.question,
          options: p.options,
          interactionRequired: p.interactionRequired,
          attachmentRequired: p.attachmentRequired,
          hint: p.hint,
          correctFeedback: p.correctFeedback,
          incorrectFeedback: p.incorrectFeedback,
          objectives: p.objectives,
          citations: p.citations,
          expectedAnswer: p.expectedAnswer,
          correctOptionId: p.correctOptionId,
          rubric: p.rubric,
          aiGenerated: true,
        })),
      );
      await tx
        .update(courseSections)
        .set({
          title: teacherTitle.trim() || plan.title, // a title the teacher typed wins
          summary: plan.summary,
          objectives: plan.objectives,
          durationMinutes: plan.durationMinutes,
          suggestedAssessments: plan.suggestedAssessments,
          status: 'ready',
          lastError: null,
          needsReview: false,
          contextWarning: plan.contextWarning,
          draftPlan: null,
          generatedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(courseSections.id, sectionId));
    });
  }
}

/** Citations must reference excerpts that were actually provided; unknown ids are dropped. */
function toDraft(plan: SectionPlan, grounding: Grounding): SectionDraft {
  const cite = (ids: string[]) => [...new Set(ids.map((id) => grounding.labels.get(id.trim())).filter((x): x is string => !!x))];
  return {
    ...plan,
    parts: plan.parts.map((p) => ({ ...p, citations: cite(p.citations), correctOptionId: p.type === 'multiple_choice' ? p.correctOptionId : null })),
    contextWarning: grounding.warning,
  };
}

interface Grounding {
  prompt: string;
  labels: Map<string, string>;
  warning: string | null;
}

const docColumns = {
  id: courseDocuments.id,
  courseId: courseDocuments.courseId,
  fileName: courseDocuments.fileName,
  kind: courseDocuments.kind,
  sizeBytes: courseDocuments.sizeBytes,
  status: courseDocuments.status,
  errorCode: courseDocuments.errorCode,
  unitCount: courseDocuments.unitCount,
  unitLabels: courseDocuments.unitLabels,
  flagged: courseDocuments.flagged,
  createdAt: courseDocuments.createdAt,
};
const asDocument = (d: { kind: string; status: string } & Omit<typeof courseDocuments.$inferSelect, 'kind' | 'status' | 'units' | 'content' | 'sha256' | 'uploadedBy' | 'updatedAt'>) => ({
  ...d,
  kind: d.kind as DocKind,
  status: d.status as 'processing' | 'ready' | 'failed',
});

/** Display-only name: no paths, control characters or markup; the storage key is the row id. */
function sanitizeFileName(name: string) {
  let decoded = name;
  try {
    decoded = decodeURIComponent(name);
  } catch {
    /* keep raw */
  }
  // eslint-disable-next-line no-control-regex
  const base = (decoded.split(/[\\/]/).pop() ?? '').replace(/[\u0000-\u001f\u007f<>"]/g, '').trim().slice(-200);
  return base || 'document';
}
const escapeAttr = (s: string) => s.replace(/[<>"&]/g, '');
/** Keeps uploaded text from closing or forging the prompt's delimiter tags. */
const neutralizeTags = (s: string) => s.replace(/<\/?\s*(excerpt|reference_documents|source_mode|teacher_request|target_audience|course)/gi, '‹$1');

/** Copy of a row without its identity/timestamps, for duplication. */
function withoutIdentity<T extends { id: string; createdAt: Date; updatedAt: Date }>(row: T): Omit<T, 'id' | 'createdAt' | 'updatedAt'> {
  const copy: Partial<T> = { ...row };
  delete copy.id;
  delete copy.createdAt;
  delete copy.updatedAt;
  return copy as Omit<T, 'id' | 'createdAt' | 'updatedAt'>;
}

/** Stored drafts may predate newer fields: parsing fills their defaults (the response encoder doesn't). */
const readDraft = (v: unknown): SectionDraft | null => (v ? sectionDraftView.parse(v) : null);

/** Explicit column mapping: request bodies are never spread into writes. */
function partValues(input: z.output<typeof updatePartBody>) {
  const v: Partial<typeof teachingParts.$inferInsert> = {};
  for (const k of ['title', 'content', 'narration', 'question', 'options', 'interactionRequired', 'hint', 'correctFeedback', 'incorrectFeedback', 'expectedAnswer', 'correctOptionId', 'rubric', 'maxAttempts', 'allowSkip', 'attachmentRequired', 'approved'] as const) {
    if (input[k] !== undefined) (v as Record<string, unknown>)[k] = input[k];
  }
  return v;
}

const asPart = (p: typeof teachingParts.$inferSelect) => ({ ...p, type: p.type as (typeof import('./courses.schemas.js').PART_TYPES)[number] });
const asJob = (j: typeof jobs.$inferSelect) => ({ ...j, status: j.status as 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' });

export type CoursesService = ReturnType<typeof createCoursesService>;
