import { audienceOverride, audienceSettings } from './audience.js';
import { DIAGRAM_KINDS, diagramCueSchema, diagramFocusSchema, lessonDiagramSchema } from './diagrams.js';
import { DOC_KINDS } from './references.js';
import { z } from 'zod';

export const PART_TYPES = [
  'introduction',
  'concept',
  'worked_example',
  'illustration',
  'resource',
  'interactive_question',
  'multiple_choice',
  'open_question',
  'exercise',
  'checkpoint',
  'summary',
] as const;
export const QUESTION_TYPES: ReadonlySet<string> = new Set(['interactive_question', 'multiple_choice', 'open_question', 'exercise', 'checkpoint']);

const lang = z.enum(['ar', 'en']);
const text = (max: number) => z.string().trim().max(max);

/** Box drawing, block elements, geometric shapes (▼ ■ ▶ ◆) and the Unicode geometric-shapes supplement. */
const GEOMETRIC = /[\u2500-\u25FF\u{1F532}-\u{1F53D}\u{1F780}-\u{1F7FF}\u2023]/gu;
const PART_TEXT = ['title', 'content', 'narration', 'question', 'hint', 'correctFeedback', 'incorrectFeedback', 'expectedAnswer', 'rubric'] as const;

/** Drops decorative geometry from lesson text. Markdown lists and punctuation stay. */
export function stripGeometricShapes(s: string) {
  return s.replace(GEOMETRIC, '').replace(/[^\S\n]{2,}/g, ' ').replace(/^[^\S\n]+|[^\S\n]+$/gm, '');
}

function stripPartGeometry(part: Record<string, unknown>) {
  for (const k of PART_TEXT) {
    if (typeof part[k] === 'string') part[k] = stripGeometricShapes(part[k]);
  }
  if (Array.isArray(part.objectives)) part.objectives = part.objectives.map((s: unknown) => (typeof s === 'string' ? stripGeometricShapes(s) : s));
  if (Array.isArray(part.options)) {
    part.options = part.options.map((opt: unknown) => {
      if (!opt || typeof opt !== 'object' || Array.isArray(opt)) return opt;
      const o: Record<string, unknown> = { ...(opt as Record<string, unknown>) };
      if (typeof o.text === 'string') o.text = stripGeometricShapes(o.text);
      return o;
    });
  }
  return part;
}

/* ───── Requests ───── */

// New courses must say who they are for; the levels may be left to the AI.
const courseAudience = audienceSettings.extend({ targetAudience: text(500).min(3) });
/** Gemini prebuilt voices offered to teachers (a fixed allowlist; the provider is never sent free text here). */
export const PREBUILT_VOICES = ['Kore', 'Puck', 'Charon', 'Aoede', 'Leda', 'Fenrir', 'Orus', 'Zephyr'] as const;
export const NARRATION_VOICES = ['auto', 'mine', ...PREBUILT_VOICES] as const;
const narrationVoice = z.enum(NARRATION_VOICES);
/** Accents per course language (Gemini TTS locales). '' = the language default. */
export const ACCENTS = { ar: ['ar-XA', 'ar-EG'], en: ['en-US', 'en-GB', 'en-IN', 'en-AU'] } as const;
const narrationAccent = z.enum(['', ...ACCENTS.ar, ...ACCENTS.en]);

/** Completion certificate designs a course can award; 'none' = no certificate. */
export const CERTIFICATE_TEMPLATES = ['none', 'classic', 'modern', 'minimal', 'playful', 'bilingual', 'heritage'] as const;
const certificate = z.enum(CERTIFICATE_TEMPLATES);

export const createCourseBody = z.object({ certificate: certificate.default('classic'), title: text(160).min(2), language: lang, description: text(2000).default(''), grade: text(40).default(''), audience: courseAudience, aiLogo: z.boolean().default(false), aiBanner: z.boolean().default(false) });
export const updateCourseBody = z.object({ title: text(160).min(2).optional(), language: lang.optional(), description: text(2000).optional(), grade: text(40).optional(), audience: courseAudience.optional(), narrationVoice: narrationVoice.optional(), narrationAccent: narrationAccent.optional(), visibility: z.enum(['private', 'public']).optional(), profileVisible: z.boolean().optional(), certificate: certificate.optional() });
export const recommendAudienceBody = z.object({ title: text(160).default(''), description: text(2000).default(''), targetAudience: text(500).min(3) });

/** general = no documents; the other two ground generation in the selected document ranges. */
export const SOURCE_MODES = ['general', 'references_only', 'references_and_general'] as const;

export const referenceInput = z
  .object({ documentId: z.uuid(), fromUnit: z.number().int().min(1), toUnit: z.number().int().min(1), showDuringExplanation: z.boolean().default(false) })
  .refine((r) => r.fromUnit <= r.toUnit, { error: 'The range start must not be after its end', path: ['toUnit'] });
const referenceList = z
  .array(referenceInput)
  .max(20)
  .refine((refs) => new Set(refs.map((r) => r.documentId)).size === refs.length, { error: 'Each document can be used once per lesson' });
export const putReferencesBody = z.object({ references: referenceList, sourceMode: z.enum(SOURCE_MODES).optional() });

// '' inherits the course audience; otherwise a real description.
const lessonAudience = text(500).refine((s) => s === '' || s.length >= 3, { error: 'Describe the audience in at least 3 characters, or leave it empty to use the course audience' });
/** Extra AI questions a learner may ask in a lesson, not counting CHECK / scored answers. */
export const ASK_LIMIT_DEFAULT = 20;
export const ASK_LIMIT_MAX = 100;
const askLimitField = z.number().int().min(0).max(ASK_LIMIT_MAX);

export const createLessonBody = z.object({
  title: text(200).default(''),
  targetAudience: lessonAudience.default(''),
  audienceOverride: audienceOverride.default({}),
  description: text(6000).default(''),
  /** Optional flowchart in teacher shorthand (`Node: description` and `A -> B`). */
  teacherFlow: text(4000).default(''),
  /** Optional teaching story or mechanism the lesson must follow. */
  teacherStory: text(4000).default(''),
  /** Extra AI questions a student may ask (not answers to “Is that clear?”). */
  askLimit: askLimitField.default(ASK_LIMIT_DEFAULT),
  references: referenceList.default([]),
  sourceMode: z.enum(SOURCE_MODES).optional(),
  autoAssessment: z.boolean().default(false),
});
export const lessonAssistBody = z.object({
  task: z.enum(['flow', 'story']),
  description: text(6000).default(''),
  documentIds: z.array(z.uuid()).max(10).default([]),
  /** Of `documentIds`, the files shown to students during the lesson. */
  shownIds: z.array(z.uuid()).max(10).default([]),
  sourceMode: z.enum(SOURCE_MODES).optional(),
  /** Reviewed flow text, used when drafting the teaching story. */
  flowText: text(4000).default(''),
});
export const lessonAssistView = z.object({ text: z.string().max(4000) });
/** LLM draft of a teacher-reviewed flowchart (labels, not stored ids). */
export const flowAssistSchema = z.object({
  title: z.string().min(1).max(120),
  kind: z.enum(['flowchart', 'architecture', 'timeline', 'mindmap', 'decision_tree', 'relationship']).default('flowchart'),
  nodes: z.array(z.object({ label: z.string().min(1).max(80), description: z.string().min(1).max(400) })).min(2).max(16),
  edges: z.array(z.object({ from: z.string().min(1).max(80), to: z.string().min(1).max(80), label: z.string().max(60).default('') })).max(32).default([]),
});
export const storyAssistSchema = z.object({ story: z.string().min(40).max(4000) });
export const updateLessonBody = z.object({
  title: text(200).optional(),
  targetAudience: lessonAudience.optional(),
  audienceOverride: audienceOverride.optional(),
  description: text(6000).optional(),
  teacherStory: text(4000).optional(),
  summary: text(2000).optional(),
  askLimit: askLimitField.optional(),
  narrationVoice: narrationVoice.nullable().optional(), // null = use the course's voice
  dueAt: z.coerce.date().nullable().optional(), // null = no deadline
});

export const reorderBody = z.object({ ids: z.array(z.uuid()).min(1).max(200) });

export const NOTE_ITEM_KINDS = ['note', 'part', 'diagram', 'chart', 'image', 'page'] as const;
export const NOTE_SVG_MAX = 700_000;
const SVG_UNSAFE = /<script[\s/>]|\bon[a-z]{1,32}\s*=|javascript\s*:|<iframe[\s/>]|<object[\s/>]|<embed[\s/>]|<link[\s/>]/i;

/** SVG clips are stored as markup and shown as images — reject scriptable payloads. */
export function isSafeSvg(s: string) {
  const t = s.trim();
  if (t.length < 11 || t.length > NOTE_SVG_MAX) return false;
  const head = t.slice(0, 180).toLowerCase();
  if (!head.includes('<svg')) return false;
  if (!head.startsWith('<svg') && !head.startsWith('<?xml')) return false;
  return !SVG_UNSAFE.test(t);
}

export const noteItem = z.object({
  id: z.uuid(),
  kind: z.enum(NOTE_ITEM_KINDS),
  title: text(200),
  text: text(20_000),
  svg: z.string().max(NOTE_SVG_MAX).refine(isSafeSvg, { error: 'Invalid svg' }).optional(),
});
/** Private lesson notes for the caller; panel clips may include a sanitized SVG image. */
const lessonNotesShape = z.object({
  text: z.string().max(20_000),
  items: z.array(noteItem).max(40),
});
export const lessonNotesBody = lessonNotesShape.refine((n) => n.items.reduce((sum, item) => sum + (item.svg?.length ?? 0), 0) <= 1_500_000, {
  error: 'Notes images are too large',
  path: ['items'],
});
export const lessonNotesView = lessonNotesShape;

const optionSchema = z.object({ id: z.string().regex(/^[a-z0-9]{1,8}$/), text: text(500).min(1).overwrite(stripGeometricShapes) });

/** Editable part fields (teacher). Same shape for create and update; create requires `type`. */
/** Which material students see when a part has both a diagram focus and a reference visual; null = automatic (diagram first). */
export const PART_MATERIALS = ['diagram', 'visual'] as const;
const partMaterial = z.enum(PART_MATERIALS).nullable();

const partFields = {
  title: text(200),
  content: text(8000),
  narration: text(8000), // Arabic narration carries tashkeel: ~1.8× the letters
  question: text(2000).nullable(),
  options: z.array(optionSchema).min(2).max(6).nullable(),
  interactionRequired: z.boolean(),
  hint: text(1000).nullable(),
  correctFeedback: text(1000).nullable(),
  incorrectFeedback: text(2000).nullable(),
  expectedAnswer: text(4000).nullable(),
  correctOptionId: z.string().max(8).nullable(),
  rubric: text(4000).nullable(),
  maxAttempts: z.number().int().min(1).max(10),
  allowSkip: z.boolean(),
  attachmentRequired: z.boolean(),
  approved: z.boolean(),
  diagramFocus: diagramFocusSchema.nullable(),
  material: partMaterial,
};
const asPartRecord = (raw: unknown) => (raw && typeof raw === 'object' && !Array.isArray(raw) ? stripPartGeometry({ ...(raw as Record<string, unknown>) }) : raw);
export const createPartBody = z.preprocess(asPartRecord, z.object({ type: z.enum(PART_TYPES), position: z.number().int().min(0).optional(), ...z.object(partFields).partial().shape }));
export const updatePartBody = z.preprocess(asPartRecord, z.object({ type: z.enum(PART_TYPES).optional(), ...z.object(partFields).partial().shape }));

/* ───── Responses ───── */

export const courseView = z.object({
  id: z.uuid(),
  // The caller's standing (list and detail): owner, editor or assigned teacher.
  access: z.enum(['owner', 'editor', 'teacher', 'viewer']).optional(),
  /** Display name of whose recorded voice narrates the course (owner, else an editor); null = a server voice. */
  narrator: z.string().nullable().optional(),
  title: z.string(),
  language: lang,
  description: z.string(),
  grade: z.string(),
  audience: audienceSettings,
  narrationVoice: z.string(),
  narrationAccent: z.string(),
  status: z.string(),
  visibility: z.enum(['private', 'public']),
  profileVisible: z.boolean(),
  certificate: z.enum(CERTIFICATE_TEMPLATES),
  sourceCourseId: z.uuid().nullable(),
  lessonCount: z.number().int(),
  /** When the logo last changed (cache key), or null when the course has none yet. */
  logoAt: z.string().nullable(),
  bannerAt: z.string().nullable(),
  /** Short-lived signed link straight to the image in the R2 courses bucket; null = use the images route. */
  logoUrl: z.string().nullable(),
  bannerUrl: z.string().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export const courseImageView = z.object({ at: z.string(), url: z.string().nullable() });

export const lessonView = z.object({
  id: z.uuid(),
  courseId: z.uuid(),
  position: z.number().int(),
  title: z.string(),
  targetAudience: z.string(),
  audienceOverride: audienceOverride,
  description: z.string(),
  teacherStory: z.string().default(''),
  sourceMode: z.string(),
  status: z.enum(['draft', 'generating', 'review', 'ready', 'failed']),
  summary: z.string(),
  objectives: z.array(z.string()),
  durationMinutes: z.number().int().nullable(),
  suggestedAssessments: z.array(z.string()),
  lastError: z.string().nullable(),
  needsReview: z.boolean(),
  autoAssessment: z.boolean(),
  contextWarning: z.string().nullable(),
  phase: z.string().nullable().optional(), // generation phase while status = generating
  phaseAt: z.string().nullable().optional(), // when that phase started (progress estimate)
  askLimit: z.number().int(),
  narrationVoice: z.string().nullable(),
  dueAt: z.date().nullable(),
  references: z.array(z.object({ documentId: z.uuid(), fromUnit: z.number().int(), toUnit: z.number().int(), showDuringExplanation: z.boolean() })),
  partCount: z.number().int(),
  updatedAt: z.date(),
});

/** A reference page or image shown while a part is narrated. */
export const partVisual = z.object({ documentId: z.uuid(), unit: z.number().int().min(1), kind: z.enum(DOC_KINDS), caption: z.string().max(200) });
const storedVisuals = z.array(partVisual).max(4).default([]); // drafts and parts from before visuals read as none
/** Read view: the file name is filled in by the server from the lesson's references. */
// url: short-lived signed link straight to the file in the R2 courses bucket (still images only); else the units route.
const visualView = partVisual.extend({ fileName: z.string().optional(), url: z.string().nullable().optional() });

/** Teacher view: includes the private grading fields. Student views (later) must use a separate schema without them. */
export const teacherPartView = z.object({
  id: z.uuid(),
  lessonId: z.uuid(),
  position: z.number().int(),
  /** Stable across drafts, reordering and regeneration; part videos attach to it. */
  partKey: z.string(),
  type: z.enum(PART_TYPES),
  title: z.string().overwrite(stripGeometricShapes),
  content: z.string().overwrite(stripGeometricShapes),
  narration: z.string().overwrite(stripGeometricShapes),
  question: z.string().overwrite(stripGeometricShapes).nullable(),
  options: z.array(optionSchema).nullable(),
  interactionRequired: z.boolean(),
  hint: z.string().nullable(),
  correctFeedback: z.string().nullable(),
  incorrectFeedback: z.string().nullable(),
  objectives: z.array(z.string()),
  citations: z.array(z.string()),
  maxAttempts: z.number().int(),
  allowSkip: z.boolean(),
  attachmentRequired: z.boolean(),
  visuals: z.array(visualView),
  usesAnswers: z.array(z.number().int()),
  diagramFocus: diagramFocusSchema.nullable().default(null),
  material: partMaterial.default(null),
  expectedAnswer: z.string().nullable(),
  correctOptionId: z.string().nullable(),
  rubric: z.string().nullable(),
  aiGenerated: z.boolean(),
  approved: z.boolean(),
  updatedAt: z.date(),
});

export const jobView = z.object({
  id: z.uuid(),
  kind: z.string(),
  targetId: z.uuid(),
  status: z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled']),
  errorCode: z.string().nullable(),
  phase: z.string().nullable(),
  updatedAt: z.date(),
});

/** The course list's numbers per card: saved parts, learners (members) and their average progress (null without learners). */
export const courseCardStats = z.object({ partCount: z.number().int(), learnerCount: z.number().int(), avgProgress: z.number().int().min(0).max(100).nullable(), lessons: z.array(z.string()) });

/** Teacher-facing document metadata; extracted text and raw bytes are never returned. */
export const documentView = z.object({
  id: z.uuid(),
  courseId: z.uuid(),
  fileName: z.string(),
  kind: z.enum(DOC_KINDS),
  sizeBytes: z.number().int(),
  status: z.enum(['processing', 'ready', 'failed']),
  errorCode: z.string().nullable(),
  unitCount: z.number().int(),
  unitLabels: z.array(z.string()).nullable(),
  flagged: z.boolean(),
  /** Drawn by AI for a lesson part (listed apart from the teacher's references). */
  aiGenerated: z.boolean(),
  /** Signed direct link to a still image in the R2 courses bucket (list only); else the units route. */
  url: z.string().nullable().optional(),
  createdAt: z.date(),
});

/* ───── AI output contract (validated before anything is saved) ───── */

const genPart = z.object({
  type: z.enum(PART_TYPES),
  title: z.string().min(1).max(200).overwrite(stripGeometricShapes),
  content: z.string().min(1).max(6000).overwrite(stripGeometricShapes).describe('Student-visible Markdown. No raw HTML.'),
  narration: z.string().min(1).max(6000).overwrite(stripGeometricShapes).describe('Plain spoken script for text-to-speech: no Markdown, URLs, equations notation or source metadata. Arabic: fully vocalised with tashkeel.'),
  question: z.string().max(2000).overwrite(stripGeometricShapes).nullable(),
  options: z.array(optionSchema).min(2).max(6).nullable(),
  correctOptionId: z.string().max(8).nullable(),
  expectedAnswer: z.string().max(3000).nullable(),
  rubric: z.string().max(3000).nullable(),
  interactionRequired: z.boolean(),
  attachmentRequired: z.boolean().describe('True only when the student must answer with a file, e.g. a photo of handwritten working or a drawn diagram.'),
  hint: z.string().max(1000).nullable(),
  correctFeedback: z.string().max(1000).nullable(),
  incorrectFeedback: z.string().max(2000).nullable(),
  objectives: z.array(z.string().max(300)).max(6),
  citations: z.array(z.string().max(300)).max(10),
  visuals: z
    .array(z.object({ excerpt: z.string().max(8), caption: z.string().max(200) }))
    .max(3)
    .describe('Excerpts with visual="true" (pages, slides, images or animations) that fit this part, best first (at most 3): the first is shown while the part is narrated and the part is written around it; the others are alternatives the teacher may pick. Each: its id (e.g. "R2") and a short caption. Empty when none fits.'),
  usesAnswers: z
    .array(z.number().int().min(1).max(20))
    .max(4)
    .describe('1-based indexes of earlier interactive_question parts whose learner answers this part should be adapted to at lesson time. Empty when none.'),
  concept: z.string().max(4).nullish().describe('The <storyline> concept id (e.g. "c2") this part teaches or, for a question, tests; null for the opening, a summary or a resource.'),
  diagramFocus: diagramFocusSchema
    .nullable()
    .default(null)
    .describe('When this part explains elements of a shared lesson diagram: that diagram\'s id, the nodes/edges it explains, and "cues" (one per narration segment, in reading order, each with an exact "quote" from "content" where those elements start being explained). Null when no diagram element is explained in this part: never attach a diagram just to have one.'),
});

const NULL_PART_KEYS = ['question', 'options', 'correctOptionId', 'expectedAnswer', 'rubric', 'hint', 'correctFeedback', 'incorrectFeedback'] as const;

function letterId(i: number) {
  return String.fromCharCode(97 + (i % 26));
}

/** Fills omitted nulls and turns `"A"` / `"1."` option ids into the stored form. */
export function normalizeLessonPlan(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const o = { ...(raw as Record<string, unknown>) };
  if (o.diagrams == null) o.diagrams = [];
  if (typeof o.durationMinutes === 'string' && Number.isFinite(Number(o.durationMinutes))) o.durationMinutes = Math.round(Number(o.durationMinutes));
  else if (typeof o.durationMinutes === 'number' && !Number.isInteger(o.durationMinutes)) o.durationMinutes = Math.round(o.durationMinutes);
  if (o.suggestedAssessments == null) o.suggestedAssessments = [];
  if (Array.isArray(o.parts)) {
    o.parts = o.parts.map((p: unknown) => {
      if (!p || typeof p !== 'object' || Array.isArray(p)) return p;
      const part = stripPartGeometry({ ...(p as Record<string, unknown>) });
      for (const k of NULL_PART_KEYS) if (part[k] === undefined || part[k] === '') part[k] = null;
      if (part.objectives == null) part.objectives = [];
      if (part.citations == null) part.citations = [];
      if (part.visuals == null) part.visuals = [];
      if (part.usesAnswers == null) part.usesAnswers = [];
      if (part.diagramFocus === undefined) part.diagramFocus = null;
      if (typeof part.interactionRequired !== 'boolean') part.interactionRequired = QUESTION_TYPES.has(String(part.type));
      if (typeof part.attachmentRequired !== 'boolean') part.attachmentRequired = false;
      if (Array.isArray(part.options) && part.options.length < 2) part.options = null;
      if (Array.isArray(part.options)) {
        part.options = part.options.map((opt: unknown, i: number) => {
          if (typeof opt === 'string') return { id: letterId(i), text: opt };
          if (!opt || typeof opt !== 'object' || Array.isArray(opt)) return opt;
          const o = { ...(opt as Record<string, unknown>) };
          if (typeof o.id === 'string') o.id = o.id.trim().toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8);
          return o;
        });
      }
      if (typeof part.correctOptionId === 'string') {
        part.correctOptionId = part.correctOptionId.trim().toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8);
      }
      return part;
    });
  }
  return o;
}

/** A welcoming opening: an introduction part that greets the learner by {{name}} on screen and aloud. */
export const isWelcome = (p: { type: string; content: string; narration: string }) => p.type === 'introduction' && p.content.includes('{{name}}') && p.narration.includes('{{name}}');

export const lessonPlanSchema = z.preprocess(
  normalizeLessonPlan,
  z
    .object({
      title: z.string().min(1).max(200),
      summary: z.string().min(1).max(2000),
      objectives: z.array(z.string().min(1).max(300)).min(1).max(8),
      durationMinutes: z.number().int().min(5).max(240),
      parts: z.array(genPart).min(3).max(20),
      diagrams: z.array(lessonDiagramSchema).max(6).default([]),
      suggestedAssessments: z.array(z.string().max(500)).max(6),
    })
    .superRefine((plan, ctx) => {
      // Semantic checks the JSON schema can't express. Failing them makes the output invalid (bounded retry).
      const intro = plan.parts[0];
      if (intro && !isWelcome(intro)) {
        ctx.addIssue({ code: 'custom', path: ['parts', 0], message: 'the first part must be an "introduction" that welcomes the learner by the exact placeholder {{name}} in its content and narration' });
      }
      plan.parts.forEach((p, i) => {
        if (p.type === 'multiple_choice') {
          if (!p.question || !p.options || !p.options.some((o) => o.id === p.correctOptionId)) {
            ctx.addIssue({ code: 'custom', path: ['parts', i], message: 'multiple_choice needs question, options and a valid correctOptionId' });
          }
        } else if (p.type === 'interactive_question') {
          // Collect-only pause: it asks, the tutor responds; there is no expected answer to score.
          if (!p.question) ctx.addIssue({ code: 'custom', path: ['parts', i], message: 'interactive_question needs a question' });
        } else if (QUESTION_TYPES.has(p.type) && (!p.question || !p.expectedAnswer)) {
          ctx.addIssue({ code: 'custom', path: ['parts', i], message: 'scored question parts need question and expectedAnswer' });
        }
      });
    }),
);
export type LessonPlan = z.output<typeof lessonPlanSchema>;

/** A part's stable key (see teaching_parts.part_key). Server-normalised: missing or duplicate keys get new ones. */
export const partKey = z.string().regex(/^[A-Za-z0-9-]{1,64}$/);
/** The part whose image/page to show (generated when it has none), in the draft under review or the saved parts. */
export const partImageBody = z.object({ partKey, source: z.enum(['draft', 'saved']) });
export const partImageView = z.object({ visual: visualView });

/** A generated plan awaiting review (teacher-only). Citations are already resolved to source labels. */
export const lessonDraftView = z.object({
  title: z.string(),
  summary: z.string(),
  objectives: z.array(z.string()),
  durationMinutes: z.number().int(),
  suggestedAssessments: z.array(z.string()),
  // Drafts stored before attachmentRequired existed read as false.
  // Drafts stored before the tutor redesign read with no adaptation links and no storyline.
  parts: z.array(genPart.extend({ key: partKey.optional(), attachmentRequired: z.boolean().default(false), visuals: z.array(visualView).max(4).default([]), usesAnswers: z.array(z.number().int()).max(4).default([]), diagramFocus: diagramFocusSchema.nullable().default(null), material: partMaterial.default(null) })),
  diagrams: z.array(lessonDiagramSchema).max(6).default([]),
  storyline: z.string().default(''),
  contextWarning: z.string().nullable(),
  // File names of references marked "show during explanation" that no part uses.
  unusedVisuals: z.array(z.string()).default([]),
});
export type LessonDraft = z.output<typeof lessonDraftView>;

const editPart = genPart.extend({
  key: partKey.optional(),
  title: text(200).min(1),
  content: text(8000).min(1),
  narration: text(4000).default(''),
  question: text(2000).nullable(),
  options: z.array(optionSchema).max(6).nullable(),
  visuals: storedVisuals,
  material: partMaterial.default(null),
});

/** Teacher edits to an existing draft; empty optional fields are normalised to null. */
export const putDraftBody = z.preprocess(
  normalizeLessonPlan,
  lessonDraftView.extend({
    suggestedAssessments: z.array(z.string().max(500)).max(6).default([]),
    parts: z.array(editPart).min(1).max(20),
  }),
);

/* ───── Tutor-style generation pipeline ───── */

/** Step 1: the teaching storyline every part follows. */
export const storylineSchema = z.object({
  scenario: z.string().min(1).max(1500).describe('The relatable problem or practical scenario that carries the whole lesson.'),
  concepts: z
    .array(
      z.object({
        id: z.string().regex(/^c\d{1,2}$/).describe('"c1", "c2", … in teaching order.'),
        name: z.string().min(1).max(120),
        idea: z.string().max(300).describe('The one idea a learner should take away, in a sentence.'),
        buildsOn: z.array(z.string().regex(/^c\d{1,2}$/)).max(4).default([]).describe('Earlier concept ids this one needs.'),
      }),
    )
    .max(14)
    .default([])
    .describe('The learning plan: the concepts this lesson teaches, one idea each, ordered from fundamentals to advanced; each needs only earlier concepts.'),
  beats: z
    .array(z.object({ goal: z.string().min(1).max(300), why: z.string().max(300).describe('Why the learner needs this beat at this point.'), concept: z.string().max(4).nullable().default(null).describe('The concept id this beat teaches; null for the opening or the wrap-up.') }))
    .min(3)
    .max(14),
  questions: z.array(z.string().max(300)).max(4).describe('Questions to ask the learner only where the answer changes the explanation. May be empty.'),
  visuals: z
    .array(
      z.object({
        beats: z.array(z.number().int().min(1).max(14)).min(1).max(14).describe('1-based beats this visual explains (consecutive beats share one visual).'),
        kind: z.enum(DIAGRAM_KINDS),
        purpose: z.string().min(1).max(300).describe('What the learner should understand from it.'),
        elements: z.array(z.string().max(80)).max(12).describe('The few elements it needs, in the order the beats introduce them.'),
      }),
    )
    .max(4)
    .default([])
    .describe('Visual plan: only beats that a diagram or chart genuinely helps. Prefer several small focused visuals over one complex one. Empty when none helps.'),
});
export type Storyline = z.output<typeof storylineSchema>;
export const storylineText = (s: Storyline) =>
  [
    `Scenario: ${s.scenario}`,
    ...s.concepts.map((c) => `Concept ${c.id}: ${c.name} — ${c.idea}${c.buildsOn.length ? ` (needs ${c.buildsOn.join(', ')})` : ''}`),
    ...s.beats.map((b, i) => `${i + 1}. ${b.goal} (why: ${b.why})${b.concept ? ` [${b.concept}]` : ''}`),
    ...s.questions.map((q) => `Ask only if useful: ${q}`),
    ...s.visuals.map((v) => `Visual for beats ${v.beats.join(', ')}: ${v.kind} — ${v.purpose} (elements, in order: ${v.elements.join('; ') || '-'})`),
  ].join('\n');

export const REVIEW_KINDS = ['continuity', 'structure', 'quality', 'question_relevance', 'reference_accuracy', 'audience', 'visual_alignment'] as const;
/** Step 3: the reviewer's verdict; issues trigger one revision pass. */
export const reviewSchema = z.object({
  ok: z.boolean(),
  issues: z.array(z.object({ part: z.number().int().min(1).max(20), kind: z.enum(REVIEW_KINDS), problem: z.string().max(400), fix: z.string().max(400) })).max(20),
});

/* ───── Live tutor (teacher preview today; student sessions reuse it) ───── */

export const tutorBody = z.object({
  /** Which parts the learner is seeing: the draft under review or the saved parts. */
  source: z.enum(['draft', 'saved']),
  task: z.enum(['adapt', 'feedback']),
  /** 0-based index of the current part. */
  part: z.number().int().min(0).max(19),
  /** Feedback only: the learner's answer; null = skipped. */
  answer: text(2000).nullable().default(null),
  /** Earlier answers in this lesson (0-based part index; null = skipped). */
  history: z.array(z.object({ part: z.number().int().min(0).max(19), answer: text(1000).nullable() })).max(20).default([]),
});
const lessonText = (max: number) => z.string().min(1).max(max).overwrite(stripGeometricShapes);
export const tutorAdaptation = z.object({
  content: lessonText(8000),
  narration: lessonText(6000),
  cues: z.array(diagramCueSchema).max(20).optional(),
});
export const tutorFeedback = z.object({
  verdict: z.enum(['correct', 'partial', 'incorrect', 'noted', 'skipped']),
  feedback: lessonText(2000),
  narration: lessonText(4000),
});

/** One rewritten part (text fields only; type, visuals and diagram focus are kept). */
export const regeneratedPartSchema = z.preprocess(
  (raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
    const o = { ...(raw as Record<string, unknown>) };
    for (const k of ['question', 'options', 'correctOptionId', 'expectedAnswer', 'rubric', 'hint', 'correctFeedback', 'incorrectFeedback']) if (o[k] === undefined || o[k] === '') o[k] = null;
    if (Array.isArray(o.options)) o.options = o.options.map((x: unknown, i: number) => (typeof x === 'string' ? { id: letterId(i), text: x } : x));
    return o;
  },
  genPart.pick({ title: true, content: true, narration: true, question: true, options: true, correctOptionId: true, expectedAnswer: true, rubric: true, hint: true, correctFeedback: true, incorrectFeedback: true }),
);
/** A new part the AI writes from the teacher's description, optionally on one page of the lesson's material. */
export const writePartBody = z.object({
  description: text(2000).min(5),
  type: z.enum(PART_TYPES),
  /** 0-based index of the part it goes after; -1 = at the start, null = at the end. */
  after: z.number().int().min(-1).max(99).nullable().default(null),
  visual: z.object({ documentId: z.uuid(), unit: z.number().int().min(1).max(10_000) }).nullable().default(null),
  attachmentRequired: z.boolean().default(false),
});
export const partIndexParams = z.object({ id: z.uuid(), index: z.coerce.number().int().min(0).max(99) });
