import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { Db } from '../../db/client.js';
import { learningMessages, learningSessions } from '../../db/schema.js';
import { AppError } from '../../shared/http/errors.js';
import type { AiService } from '../ai/ai.service.js';
import type { CoursesService, LearningPart } from '../courses/courses.service.js';
import { TUTOR_CHAT_SYSTEM_PROMPT } from './tutoring.prompts.js';
import { learnerMemory, MAX_ATTEMPTS, tutorTurnOutput, type LearnerMemory, type SessionView, type startSessionBody, type turnBody } from './tutoring.schemas.js';

type Owner = { id: string };
type Session = typeof learningSessions.$inferSelect;
const notFound = () => new AppError(404, 'NOT_FOUND', 'Resource not found');
type Context = Awaited<ReturnType<CoursesService['learningContext']>>;
type Highlight = { diagramId: string | null; nodes: string[]; edges: string[] };

const RECENT_MESSAGES = 12;
const VIEW_MESSAGES = 80;
const MEMORY_CAP = 20;
/** Learner text and course fields can't open or close the prompt's own blocks. */
const neutralize = (s: string, max = 2000) => s.replace(/</g, '‹').slice(0, max);

const DONE = { ar: 'أحسنت! لقد أنهيت هذا الدرس. 🎉', en: 'Well done, you have finished this lesson! 🎉' };
const PART_DONE = { ar: 'انتهت معاينة هذا الجزء.', en: 'That is the end of this part.' };
/** Asked after every explanation part; question parts already end with their own question. */
const CHECK = { ar: 'هل الفكرة واضحة؟', en: 'Is that clear?' };

/**
 * The live tutor: one engine for teacher previews and (once enrolment exists) real learners.
 * Session position, memory and progression are decided here; the model only proposes.
 */
export function createTutoringService(db: Db, ai: AiService, courses: CoursesService) {
  async function ownSession(owner: Owner, id: string) {
    const [s] = await db.select().from(learningSessions).where(and(eq(learningSessions.id, id), eq(learningSessions.userId, owner.id))).limit(1);
    if (!s) throw notFound();
    return s;
  }

  const partMessage = (p: LearningPart) => [p.content.trim(), p.question ? `**${p.question.trim()}**` : ''].filter(Boolean).join('\n\n');
  const focusOf = (p: LearningPart | undefined): Highlight | null => (p?.diagramFocus ? { diagramId: p.diagramFocus.diagramId, nodes: p.diagramFocus.nodes, edges: p.diagramFocus.edges } : null);

  async function addMessage(s: Pick<Session, 'id' | 'sectionId' | 'partIndex'>, m: { role: 'tutor' | 'learner'; text: string; highlights?: Highlight | null; clientTurnId?: string }) {
    await db.insert(learningMessages).values({ sessionId: s.id, sectionId: s.sectionId, partIndex: s.partIndex, role: m.role, text: m.text, highlights: m.highlights ?? null, clientTurnId: m.clientTurnId ?? null });
  }

  async function present(s: Pick<Session, 'id' | 'sectionId' | 'partIndex'>, ctx: Context) {
    const p = ctx.parts[s.partIndex];
    if (!p) return;
    await addMessage(s, { role: 'tutor', text: partMessage(p), highlights: focusOf(p) });
    if (!p.question) await addMessage(s, { role: 'tutor', text: CHECK[ctx.course.language] });
  }

  async function view(owner: Owner, s: Session, ctx?: Context): Promise<SessionView> {
    const c = ctx ?? (await courses.learningContext(owner, s.sectionId, s.source as 'draft' | 'saved'));
    const msgs = await db.select().from(learningMessages).where(eq(learningMessages.sessionId, s.id)).orderBy(desc(learningMessages.createdAt), desc(learningMessages.id)).limit(VIEW_MESSAGES);
    const p = s.status === 'active' ? c.parts[s.partIndex] : undefined;
    return {
      id: s.id,
      kind: s.kind as 'preview' | 'student',
      status: s.status as 'active' | 'finished',
      scope: s.onlyPart === null ? 'section' : 'part',
      version: s.version,
      courseTitle: c.course.title,
      language: c.course.language,
      section: { id: c.section.id, title: c.section.title, index: Math.max(0, c.outline.findIndex((o) => o.id === c.section.id)), count: c.outline.length },
      part: p
        ? {
            index: s.partIndex,
            total: c.parts.length,
            title: p.title,
            type: p.type,
            question: p.question,
            options: p.options?.map((o) => ({ id: o.id, text: o.text })) ?? null,
            visuals: p.visuals,
            diagramFocus: focusOf(p),
          }
        : null,
      syllabus: c.outline.map((o) => ({ id: o.id, title: o.title, parts: o.partTitles })),
      attempts: s.attempts,
      maxAttempts: MAX_ATTEMPTS,
      diagrams: c.diagrams,
      messages: msgs.reverse().map((m) => ({ id: m.id, role: m.role as 'tutor' | 'learner', text: m.text, sectionId: m.sectionId, partIndex: m.partIndex, highlights: (m.highlights as Highlight | null) ?? null, createdAt: m.createdAt })),
    };
  }

  /** Next part, else the next section that has saved parts (previews of a draft continue into saved sections), else finished. */
  async function advance(owner: Owner, s: Session, ctx: Context): Promise<{ s: Session; ctx: Context }> {
    if (s.onlyPart !== null) {
      const [done] = await db.update(learningSessions).set({ status: 'finished', attempts: 0, updatedAt: new Date() }).where(eq(learningSessions.id, s.id)).returning();
      await addMessage(must(done), { role: 'tutor', text: PART_DONE[ctx.course.language] });
      return { s: must(done), ctx };
    }
    if (s.partIndex + 1 < ctx.parts.length) {
      const [next] = await db.update(learningSessions).set({ partIndex: s.partIndex + 1, attempts: 0, updatedAt: new Date() }).where(eq(learningSessions.id, s.id)).returning();
      await present(must(next), ctx);
      return { s: must(next), ctx };
    }
    const at = ctx.outline.findIndex((o) => o.id === ctx.section.id);
    const following = ctx.outline.slice(at + 1).find((o) => o.partTitles.length);
    if (following) {
      const nextCtx = await courses.learningContext(owner, following.id, 'saved');
      const [next] = await db.update(learningSessions).set({ sectionId: following.id, source: 'saved', partIndex: 0, attempts: 0, updatedAt: new Date() }).where(eq(learningSessions.id, s.id)).returning();
      await present(must(next), nextCtx);
      return { s: must(next), ctx: nextCtx };
    }
    const [done] = await db.update(learningSessions).set({ status: 'finished', attempts: 0, updatedAt: new Date() }).where(eq(learningSessions.id, s.id)).returning();
    await addMessage(must(done), { role: 'tutor', text: DONE[ctx.course.language] });
    return { s: must(done), ctx };
  }

  async function prompt(owner: Owner, s: Session, ctx: Context, memory: LearnerMemory, action: 'message' | 'again', text: string) {
    const p = must(ctx.parts[s.partIndex]);
    const recent = await db.select().from(learningMessages).where(eq(learningMessages.sessionId, s.id)).orderBy(desc(learningMessages.createdAt), desc(learningMessages.id)).limit(RECENT_MESSAGES);
    const excerpts = await courses.retrieveForCourse(owner, ctx.course.id, `${p.title}\n${text}`.slice(0, 2000));
    const diagram = p.diagramFocus ? ctx.diagrams.find((d) => d.id === p.diagramFocus?.diagramId) : undefined;
    const prev = ctx.parts[s.partIndex - 1];
    const next = ctx.parts[s.partIndex + 1];
    const brief = (x: LearningPart) => `${neutralize(x.title, 200)}\n${neutralize(x.content, 900)}`;
    return [
      `<course language="${ctx.course.language}">${neutralize(ctx.course.title, 200)}</course>`,
      ctx.course.description ? `<course_description>${neutralize(ctx.course.description, 1000)}</course_description>` : '',
      ctx.audience,
      `<course_outline>\n${ctx.outline.map((o, i) => `${i + 1}. ${neutralize(o.title || '(untitled)', 160)}${o.id === ctx.section.id ? ' (current section)' : ''}${o.summary ? ` — ${neutralize(o.summary, 300)}` : ''}\n   parts: ${o.partTitles.map((t) => neutralize(t, 80)).join('; ')}`).join('\n')}\n</course_outline>`,
      ctx.section.objectives.length ? `<objectives>\n${ctx.section.objectives.map((o) => neutralize(o, 200)).join('\n')}\n</objectives>` : '',
      ctx.section.storyline ? `<storyline>\n${neutralize(ctx.section.storyline, 2000)}\n</storyline>` : '',
      `<lesson_parts>\n${ctx.parts.map((x, i) => `${i + 1}. ${neutralize(x.title, 120)}${i === s.partIndex ? '  ← current' : i > s.partIndex ? '  (upcoming)' : ''}`).join('\n')}\n</lesson_parts>`,
      prev ? `<previous_part>\n${brief(prev)}\n</previous_part>` : '',
      [
        `<current_part index="${s.partIndex + 1}" type="${p.type}">`,
        `title: ${neutralize(p.title, 200)}`,
        `content:\n${neutralize(p.content, 3000)}`,
        p.question ? `question: ${neutralize(p.question, 1000)}` : '',
        p.options ? `options: ${p.options.map((o) => `${o.id}: ${neutralize(o.text, 200)}`).join(' | ')}` : '',
        // Judging material: the response schema has no field that echoes it.
        p.correctOptionId ? `<correct_option>${p.correctOptionId}</correct_option>` : '',
        p.expectedAnswer ? `<expected_answer>${neutralize(p.expectedAnswer, 1000)}</expected_answer>` : '',
        p.rubric ? `<rubric>${neutralize(p.rubric, 1000)}</rubric>` : '',
        p.incorrectFeedback ? `misconception_guidance: ${neutralize(p.incorrectFeedback, 800)}` : '',
        '</current_part>',
      ]
        .filter(Boolean)
        .join('\n'),
      next ? `<next_part>\n${brief(next)}\n</next_part>` : '',
      diagram
        ? `<diagram id="${diagram.id}" kind="${diagram.kind}">\n${diagram.nodes.map((n) => `node ${n.id}: ${neutralize(n.label, 80)}`).join('\n')}\n${diagram.edges.map((e) => `edge ${e.id}: ${e.from} → ${e.to}${e.label ? ` (${neutralize(e.label, 60)})` : ''}`).join('\n')}\n</diagram>`
        : '',
      excerpts.length
        ? `<reference_documents>\n${excerpts.map((t, i) => `<excerpt id="T${i + 1}">\n${t}\n</excerpt>`).join('\n')}\n</reference_documents>\n<source_mode>${ctx.sourceMode === 'references_only' ? 'references_only' : 'references_and_general'}</source_mode>`
        : '',
      `<learner_memory>\nunderstood: ${memory.understood.join('; ') || '-'}\nmisconceptions: ${memory.misconceptions.join('; ') || '-'}\npreferences: ${memory.preferences.join('; ') || '-'}\n</learner_memory>`,
      `<attempts>${s.attempts} of ${MAX_ATTEMPTS}</attempts>`,
      // ponytail: last N messages verbatim + memory notes stand in for a conversation summary; summarise older turns if prompts grow.
      `<conversation>\n${recent
        .reverse()
        .map((m) => (m.role === 'learner' ? `learner: ${neutralize(m.text, 600)}` : `tutor: ${neutralize(m.text, 600)}`))
        .join('\n')}\n</conversation>`,
      `<learner_action>${action}</learner_action>`,
      `<learner_message>${neutralize(text)}</learner_message>`,
    ]
      .filter(Boolean)
      .join('\n');
  }

  const merge = (a: string[], b: string[]) => [...new Set([...a, ...b.map((x) => x.trim()).filter(Boolean)])].slice(-MEMORY_CAP);

  return {
    /** Resumes this user's preview of the section, or starts a fresh one (restart drops the old one). */
    async start(owner: Owner, input: z.output<typeof startSessionBody>) {
      const ctx = await courses.learningContext(owner, input.sectionId, input.source);
      if (!ctx.parts.length) throw new AppError(409, 'NO_PARTS', 'This section has no parts to learn yet');
      const scope = and(eq(learningSessions.userId, owner.id), eq(learningSessions.courseId, ctx.course.id), eq(learningSessions.kind, 'preview'));
      if (input.part !== undefined) {
        // A part preview always starts clean, exactly as a student would first see that part.
        if (!ctx.parts[input.part]) throw notFound();
        await db.delete(learningSessions).where(scope);
        const [s] = await db
          .insert(learningSessions)
          .values({ userId: owner.id, courseId: ctx.course.id, kind: 'preview', source: input.source, sectionId: ctx.section.id, partIndex: input.part, onlyPart: input.part })
          .returning();
        await present(must(s), ctx);
        return view(owner, must(s), ctx);
      }
      if (input.restart) {
        await db.delete(learningSessions).where(scope);
      } else {
        const [existing] = await db
          .select()
          .from(learningSessions)
          .where(and(scope, eq(learningSessions.sectionId, ctx.section.id), eq(learningSessions.source, input.source), eq(learningSessions.status, 'active'), isNull(learningSessions.onlyPart)))
          .orderBy(desc(learningSessions.updatedAt))
          .limit(1);
        if (existing) return view(owner, existing, ctx);
      }
      const [s] = await db.insert(learningSessions).values({ userId: owner.id, courseId: ctx.course.id, kind: 'preview', source: input.source, sectionId: ctx.section.id }).returning();
      await present(must(s), ctx);
      return view(owner, must(s), ctx);
    },

    async get(owner: Owner, id: string) {
      return view(owner, await ownSession(owner, id));
    },

    async remove(owner: Owner, id: string) {
      const s = await ownSession(owner, id);
      await db.delete(learningSessions).where(eq(learningSessions.id, s.id));
    },

    async turn(owner: Owner, id: string, input: z.output<typeof turnBody>) {
      const current = await ownSession(owner, id);
      // A retried request (same turn id) gets the current state instead of a second answer.
      const [seen] = await db.select({ id: learningMessages.id }).from(learningMessages).where(and(eq(learningMessages.sessionId, current.id), eq(learningMessages.clientTurnId, input.turnId))).limit(1);
      if (seen) return view(owner, current);
      if (current.status !== 'active') throw new AppError(409, 'SESSION_FINISHED', 'This lesson is finished; restart to learn it again');
      // Claim the turn: overlapping or stale requests lose here, before any model call.
      const [s] = await db
        .update(learningSessions)
        .set({ version: sql`${learningSessions.version} + 1`, updatedAt: new Date() })
        .where(and(eq(learningSessions.id, current.id), eq(learningSessions.version, input.version)))
        .returning();
      if (!s) throw new AppError(409, 'STALE_TURN', 'The lesson moved on; reload it');
      let ctx = await courses.learningContext(owner, s.sectionId, s.source as 'draft' | 'saved');
      // The draft may have shrunk since the last turn.
      if (!ctx.parts[s.partIndex]) return view(owner, (await advance(owner, { ...s, partIndex: ctx.parts.length - 1 }, ctx)).s);
      const label = input.text ?? input.action;
      await addMessage(s, { role: 'learner', text: label, clientTurnId: input.turnId });

      if (input.action === 'skip' || input.action === 'understood') {
        const out = await advance(owner, s, ctx);
        return view(owner, out.s, out.ctx);
      }

      const memory = learnerMemory.parse(s.memory);
      const content = await prompt(owner, s, ctx, memory, input.action, label);
      const out = await ai.generateObject(
        { userId: owner.id, feature: 'tutor_chat' },
        { system: TUTOR_CHAT_SYSTEM_PROMPT, messages: [{ role: 'user', content }], temperature: 0.5, maxOutputTokens: ctx.course.language === 'ar' ? 3000 : 1500 },
        tutorTurnOutput,
      );
      const part = must(ctx.parts[s.partIndex]);
      const diagram = part.diagramFocus ? ctx.diagrams.find((d) => d.id === part.diagramFocus?.diagramId) : undefined;
      const nodes = new Set(diagram?.nodes.map((n) => n.id));
      const edges = new Set(diagram?.edges.map((e) => e.id));
      // Only ids that exist in this part's diagram survive.
      const highlights = diagram ? { diagramId: diagram.id, nodes: out.highlights.nodes.filter((n) => nodes.has(n)), edges: out.highlights.edges.filter((e) => edges.has(e)) } : null;
      await addMessage(s, { role: 'tutor', text: out.reply, highlights });

      const moveOn = out.comprehension === 'understood' && out.nextAction === 'continue';
      const reexplained = ['explain', 'clarify', 'repeat', 'prerequisite'].includes(out.nextAction) || input.action === 'again';
      const [saved] = await db
        .update(learningSessions)
        .set({
          memory: {
            understood: merge(memory.understood, out.memory.understood),
            misconceptions: merge(memory.misconceptions, out.memory.misconceptions),
            preferences: merge(memory.preferences, out.memory.preferences),
          },
          attempts: moveOn ? s.attempts : Math.min(MAX_ATTEMPTS, s.attempts + (reexplained ? 1 : 0)),
          updatedAt: new Date(),
        })
        .where(eq(learningSessions.id, s.id))
        .returning();
      let next = must(saved);
      if (moveOn) ({ s: next, ctx } = await advance(owner, next, ctx));
      return view(owner, next, ctx);
    },
  };
}
export type TutoringService = ReturnType<typeof createTutoringService>;

function must<T>(v: T | undefined): T {
  if (v === undefined) throw new Error('unreachable: missing row');
  return v;
}
