import { z } from 'zod';
import { lessonDiagramSchema } from '../courses/diagrams.js';

/** video_continue / video_skip leave a part's video stage (a required video must be watched, or have failed to play). */
export const LEARNER_ACTIONS = ['message', 'understood', 'again', 'skip', 'video_continue', 'video_skip'] as const;
export const COMPREHENSION = ['unknown', 'understood', 'partial', 'confused', 'incorrect'] as const;
export const NEXT_ACTIONS = ['explain', 'clarify', 'ask', 'evaluate', 'prerequisite', 'repeat', 'continue', 'reveal'] as const;
/** Re-explanations of one part before the tutor wraps up and offers to move on (the learner can always skip). */
export const MAX_ATTEMPTS = 3;

const ids = z.array(z.string().max(40)).max(12).default([]);
const notes = z.array(z.string().max(160)).max(5).default([]);

export const startSessionBody = z.object({
  lessonId: z.uuid(),
  /** draft = the lesson's draft under review; saved = its saved parts. */
  source: z.enum(['draft', 'saved']),
  /** Discard this user's earlier preview of the lesson and start over. */
  restart: z.boolean().default(false),
  /** Preview just this part (0-based): always a fresh session that ends after it. */
  part: z.number().int().min(0).max(19).optional(),
});

export const videoProgressBody = z.object({
  videoId: z.uuid(),
  position: z.number().min(0).max(86_400),
  duration: z.number().min(0).max(86_400),
  /** progress = periodic position; ended = played to the end; failed = the browser could not play it. */
  event: z.enum(['progress', 'ended', 'failed']),
});

export const turnBody = z
  .object({
    /** Client-generated, so a retried request is answered once. */
    turnId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
    /** The session version the client is looking at; an older one is stale and rejected. */
    version: z.number().int().min(0),
    action: z.enum(LEARNER_ACTIONS),
    text: z.string().trim().max(2000).optional(),
  })
  .refine((b) => b.action !== 'message' || !!b.text, { error: 'A message needs text', path: ['text'] });

const segment = z.object({
  text: z.string().min(1).max(1500).describe('One short narration segment (one or two sentences, or one short list).'),
  nodes: ids.describe('Ids of <diagrams> nodes this segment explains; empty when none.'),
  edges: ids,
});

/**
 * What the tutor model returns for one turn. Validated before anything is stored or shown.
 * The reply comes as narration segments, each mapped to the diagram elements it explains, so highlights follow speech.
 */
export const tutorTurnOutput = z.preprocess(
  // Older single-string replies still validate: one segment with the old highlight.
  (raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
    const o = raw as Record<string, unknown>;
    if (o.segments !== undefined || typeof o.reply !== 'string') return raw;
    const h = (o.highlights ?? {}) as { nodes?: unknown; edges?: unknown };
    return { ...o, segments: [{ text: o.reply, nodes: h.nodes ?? [], edges: h.edges ?? [] }] };
  },
  z.object({
    segments: z.array(segment).min(1).max(8),
    diagramId: z.string().max(40).nullable().default(null).describe('The <diagrams> id that best supports this reply, or null to keep the current material.'),
    comprehension: z.enum(COMPREHENSION),
    nextAction: z.enum(NEXT_ACTIONS),
    check: z
      .object({ kind: z.enum(['choice', 'yes_no', 'text']), options: z.array(z.string().trim().min(1).max(160)).max(5).default([]) })
      .nullable()
      .default(null)
      .describe('How the learner answers the question that ends this reply, or null when it asks nothing.'),
    advancedQuestion: z.boolean().default(false).describe('True only when <learner_message> is a good, advanced question on the lesson topic.'),
    illustration: z.string().trim().max(300).nullable().default(null).describe('A short description of one picture that would help this reply, or null.'),
    memory: z.object({ understood: notes, misconceptions: notes, preferences: notes }).default({ understood: [], misconceptions: [], preferences: [] }),
  }),
);
export type TutorTurnOutput = z.output<typeof tutorTurnOutput>;

/** Stored per session; merged after every turn, capped so prompts stay small. */
export const learnerMemory = z.object({
  understood: z.array(z.string()).default([]),
  misconceptions: z.array(z.string()).default([]),
  preferences: z.array(z.string()).default([]),
  /** What the learner answered to this session's interactive questions (part number in that lesson): personalises later parts. */
  answers: z.array(z.object({ lessonId: z.string(), part: z.number().int(), text: z.string().max(600) })).default([]),
});
/** A part re-framed around the learner's answers (stored on this session's message only, never on the lesson). */
export const personalizedPart = z.object({ content: z.string().trim().min(1).max(3000), narration: z.string().trim().min(1).max(3000) });
export type LearnerMemory = z.output<typeof learnerMemory>;

const visual = z.object({ documentId: z.uuid(), unit: z.number().int(), kind: z.string(), caption: z.string(), url: z.string().nullable().optional() }); // url: signed R2 link
const cue = z.object({ at: z.number().int(), nodes: z.array(z.string()), edges: z.array(z.string()) });
/** Diagram elements for a part or message; cues switch them per narration segment (offsets into the message text). */
const highlight = z.object({ diagramId: z.string().nullable(), nodes: z.array(z.string()), edges: z.array(z.string()), cues: z.array(cue).default([]) });

/** Student-safe: never carries expected answers, correct options, rubrics or upcoming parts. */
export const sessionView = z.object({
  id: z.uuid(),
  /** Narration voice for this lesson, as the admin chose it (falls back to the browser when Gemini TTS is unavailable). */
  voice: z.enum(['gemini', 'browser']),
  kind: z.enum(['preview', 'student']),
  status: z.enum(['active', 'finished']),
  /** lesson = learn on from here; part = a single-part preview. */
  scope: z.enum(['lesson', 'part']),
  version: z.number().int(),
  courseTitle: z.string(),
  language: z.enum(['ar', 'en']),
  lesson: z.object({ id: z.uuid(), title: z.string(), index: z.number().int(), count: z.number().int() }),
  part: z
    .object({
      index: z.number().int(),
      total: z.number().int(),
      title: z.string(),
      type: z.string(),
      question: z.string().nullable(),
      options: z.array(z.object({ id: z.string(), text: z.string() })).nullable(),
      visuals: z.array(visual),
      /** Spoken script for this part (Arabic: fully vocalised). Student-safe; never an answer key. */
      narration: z.string(),
      diagramFocus: highlight.nullable(),
      /** The part's teacher video (ready ones only), with this session's resume position. */
      video: z
        .object({ id: z.uuid(), required: z.boolean(), hasCaptions: z.boolean(), position: z.number(), completed: z.boolean(), failed: z.boolean() })
        .nullable(),
    })
    .nullable(),
  /** The part is done and its video is showing; video_continue / video_skip moves on. */
  videoStage: z.boolean(),
  /** Course outline for the syllabus: lesson and part titles only (no content, no answers). */
  syllabus: z.array(z.object({ id: z.uuid(), title: z.string(), parts: z.array(z.string()) })),
  attempts: z.number().int(),
  maxAttempts: z.number().int(),
  /** Extra AI questions allowed in this lesson (snapshotted); asksUsed counts free-form questions only. */
  askLimit: z.number().int(),
  asksUsed: z.number().int(),
  diagrams: z.array(lessonDiagramSchema),
  messages: z.array(
    z.object({
      id: z.uuid(),
      role: z.enum(['tutor', 'learner']),
      text: z.string(),
      lessonId: z.uuid(),
      partIndex: z.number().int(),
      highlights: highlight.nullable(),
      /** The tutor suggested a picture for this reply: the client may ask for it (generated on demand). */
      illustration: z.boolean(),
      /** The tutor's "you finished this lesson" message: the certificate is shown right after it. */
      finished: z.boolean(),
      /** Practice this reply started: played in the same chat once written (`assignmentId` is set then). */
      practice: z.object({ status: z.enum(['writing', 'ready', 'failed']), assignmentId: z.uuid().nullable() }).nullable(),
      /** How to answer the question this tutor message asks (shown under the latest one); clear = "Is that clear?". */
      check: z.object({ kind: z.enum(['choice', 'yes_no', 'text', 'clear', 'next']), options: z.array(z.object({ id: z.string(), text: z.string() })) }).nullable(),
      createdAt: z.date(),
    }),
  ),
});
export type SessionView = z.output<typeof sessionView>;

/** A fresh question for a question part, written at play time from the teacher's description. The answer key stays server-side. */
export const questionVariantOutput = z
  .object({
    question: z.string().trim().min(1).max(1000),
    options: z.array(z.string().trim().min(1).max(200)).min(2).max(5).nullable().default(null).describe('Answer options without letters, only for multiple_choice; otherwise null.'),
    correctOption: z.number().int().min(0).max(4).nullable().default(null).describe('Index into options of the one right answer; null without options.'),
    expectedAnswer: z.string().trim().max(1000).nullable().default(null).describe('A model answer the tutor judges against; null for interactive_question.'),
  })
  .refine((v) => (v.options ? v.correctOption !== null && v.correctOption < v.options.length : v.correctOption === null), { error: 'correctOption must point into options' });

/** A follow-up the learner writes once the lesson is finished (more practice, or an explanation). */
export const afterBody = z.object({
  turnId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  text: z.string().trim().min(1).max(2000),
});
export const afterOutput = z.object({
  intent: z.enum(['practice', 'explain', 'other']),
  scope: z.enum(['lesson', 'course']),
  focus: z.string().max(500),
  reply: z.string().trim().min(1).max(6000),
});
