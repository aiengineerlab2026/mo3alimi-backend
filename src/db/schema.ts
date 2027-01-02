import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  boolean,
  customType,
  primaryKey,
  date,
  index,
  integer,
  jsonb,
  numeric,
  real,
  pgSchema,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * All tables live in the private `app` schema: Supabase's Data API exposes `public`, not `app`.
 * RLS is also enabled with no policies (defense in depth): anon/authenticated roles get nothing,
 * while the backend's owner role is unaffected.
 */
export const app = pgSchema('app');
export const roleEnum = app.enum('role', ['admin', 'teacher', 'student', 'organization']);

const id = () => uuid('id').primaryKey().defaultRandom();
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

export const users = app
  .table(
  'users',
  {
    id: id(),
    username: text('username').notNull(), // stored lower-case
    email: text('email'), // stored lower-case
    displayName: text('display_name').notNull(),
    role: roleEnum('role').notNull(),
    passwordHash: text('password_hash').notNull(),
    mustChangePassword: boolean('must_change_password').notNull().default(false),
    disabled: boolean('disabled').notNull().default(false),
    // Dev-seeded accounts (admin/admin) are refused at login outside NODE_ENV=development.
    devSeed: boolean('dev_seed').notNull().default(false),
    locale: text('locale').notNull().default('ar'),
    // Public profile (shown to signed-in users): a short headline and an about text.
    headline: text('headline').notNull().default(''),
    bio: text('bio').notNull().default(''),
    // A student's school grade as they typed it at sign-up (free text for now); empty for other roles.
    grade: text('grade').notNull().default(''),
    createdAt: createdAt(),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
  },
  (t) => [uniqueIndex('users_username_uq').on(t.username), uniqueIndex('users_email_uq').on(t.email)],
  )
  .enableRLS();

export const sessions = app
  .table(
  'sessions',
  {
    id: id(),
    tokenHash: text('token_hash').notNull(), // sha256 of the bearer token; the token itself is never stored
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    ip: text('ip'),
  },
  (t) => [uniqueIndex('sessions_token_hash_uq').on(t.tokenHash), index('sessions_user_idx').on(t.userId)],
  )
  .enableRLS();

/** One-use, one-minute tickets that let the browser open the chat socket without ever holding the session token. */
export const socketTickets = app
  .table(
  'socket_tickets',
  {
    tokenHash: text('token_hash').primaryKey(), // sha256 of the ticket; the ticket itself is never stored
    sessionId: uuid('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [index('socket_tickets_session_idx').on(t.sessionId)],
  )
  .enableRLS();

export const passwordResets = app
  .table(
  'password_resets',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('password_resets_token_uq').on(t.tokenHash), index('password_resets_user_idx').on(t.userId)],
  )
  .enableRLS();

export const auditLogs = app
  .table(
  'audit_logs',
  {
    id: id(),
    actorId: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }),
    action: text('action').notNull(),
    targetType: text('target_type'),
    targetId: text('target_id'),
    metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
    ip: text('ip'),
    createdAt: createdAt(),
  },
  (t) => [index('audit_logs_created_idx').on(t.createdAt), index('audit_logs_actor_idx').on(t.actorId)],
  )
  .enableRLS();

/** Singleton row (id = 1). Holds which text model is active; credentials stay in env. */
export const llmSettings = app
  .table('llm_settings', {
  id: integer('id').primaryKey().default(1),
  activeModelKey: text('active_model_key'),
  /** Lesson narration voice chosen by an admin: 'gemini' (server TTS) or 'browser' (the device's own voice). */
  voiceEngine: text('voice_engine').notNull().default('gemini'),
  updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  })
  .enableRLS();

export const aiUsage = app
  .table(
  'ai_usage',
  {
    id: id(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    feature: text('feature').notNull(),
    modelKey: text('model_key').notNull(),
    modelId: text('model_id').notNull(),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    costUsd: numeric('cost_usd', { precision: 12, scale: 6 }),
    latencyMs: integer('latency_ms').notNull().default(0),
    status: text('status').notNull(), // ok | error
    errorCode: text('error_code'),
    createdAt: createdAt(),
  },
  (t) => [index('ai_usage_user_created_idx').on(t.userId, t.createdAt), index('ai_usage_created_idx').on(t.createdAt)],
  )
  .enableRLS();

export const conversations = app
  .table(
  'conversations',
  {
    id: id(),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull().default('general'), // general | course_builder | tutor
    title: text('title').notNull().default(''),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('conversations_owner_updated_idx').on(t.ownerId, t.updatedAt)],
  )
  .enableRLS();

export const messages = app
  .table(
  'messages',
  {
    id: id(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    role: text('role').notNull(), // user | assistant
    content: text('content').notNull(),
    metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    createdAt: createdAt(),
  },
  (t) => [index('messages_conversation_created_idx').on(t.conversationId, t.createdAt)],
  )
  .enableRLS();

/** Anonymous guest usage counters. key = "g:<guest id>" (lifetime) or "ip:<address>" (per day). No PII beyond the IP. */
export const guestQuota = app
  .table('guest_quota', {
    key: text('key').primaryKey(),
    windowStart: date('window_start').notNull(),
    count: integer('count').notNull().default(0),
  })
  .enableRLS();

/* ───────────── Course builder ───────────── */

export const courses = app
  .table(
    'courses',
    {
      id: id(),
      ownerId: uuid('owner_id')
        .notNull()
        .references(() => users.id, { onDelete: 'cascade' }),
      title: text('title').notNull(),
      language: text('language').notNull(), // ar | en
      description: text('description').notNull().default(''),
      // Optional school grade the course is for (free text, e.g. "Grade 4"); '' = not set.
      grade: text('grade').notNull().default(''),
      // Narration voice: 'auto' (the owner's cloned voice when they have one), 'mine', or a prebuilt voice name.
      narrationVoice: text('narration_voice').notNull().default('auto'),
      // TTS locale for the course language ('' = the language's default, e.g. ar-XA Modern Standard Arabic).
      narrationAccent: text('narration_accent').notNull().default(''),
      // Audience and teaching settings (AudienceSettings); lessons inherit them. {} on courses created before them.
      audience: jsonb('audience').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
      status: text('status').notNull().default('draft'), // draft | published
      // public: listed in Explore and anyone signed in may join; private: invited users only. Admin public courses
      // are also templates teachers may duplicate.
      visibility: text('visibility').$type<'private' | 'public'>().notNull().default('public'), // private | public; new courses are public
      // Listed on the owner's profile page.
      profileVisible: boolean('profile_visible').notNull().default(false),
      // Completion certificate design (CERTIFICATE_TEMPLATES), or 'none' when the course gives no certificate.
      certificate: text('certificate').$type<'none' | 'classic' | 'modern' | 'minimal' | 'playful' | 'bilingual' | 'heritage'>().notNull().default('classic'),
      // The admin course this one was duplicated from (null when original or the source was deleted).
      sourceCourseId: uuid('source_course_id').references((): AnyPgColumn => courses.id, { onDelete: 'set null' }),
      createdAt: createdAt(),
      updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [index('courses_owner_created_idx').on(t.ownerId, t.createdAt), index('courses_visibility_created_idx').on(t.visibility, t.createdAt), index('courses_source_idx').on(t.sourceCourseId)],
  )
  .enableRLS();

export const courseLessons = app
  .table(
    'course_lessons',
    {
      id: id(),
      courseId: uuid('course_id')
        .notNull()
        .references(() => courses.id, { onDelete: 'cascade' }),
      position: integer('position').notNull(),
      title: text('title').notNull().default(''),
      targetAudience: text('target_audience').notNull().default(''), // '' inherits the course audience
      // Lesson-level AudienceOverride: absent keys inherit the course settings.
      audienceOverride: jsonb('audience_override').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
      description: text('description').notNull().default(''),
      sourceMode: text('source_mode').notNull().default('general'), // reference_only | general
      status: text('status').notNull().default('draft'), // draft | generating | review | ready | failed
      summary: text('summary').notNull().default(''),
      objectives: jsonb('objectives').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
      durationMinutes: integer('duration_minutes'),
      suggestedAssessments: jsonb('suggested_assessments').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
      lastError: text('last_error'),
      // References or ranges changed after generation: parts may no longer match their sources.
      needsReview: boolean('needs_review').notNull().default(false),
      // AI output awaiting the teacher's review: saved parts are untouched until it is accepted.
      draftPlan: jsonb('draft_plan').$type<Record<string, unknown> | null>(),
      // Teacher asked for an AI assessment at creation; queued once the generated parts are saved.
      autoAssessment: boolean('auto_assessment').notNull().default(false),
      // Set when the selected ranges exceeded the generation context and were narrowed by retrieval.
      contextWarning: text('context_warning'),
      // The teaching storyline the parts were written from; context for the live tutor.
      storyline: text('storyline').notNull().default(''),
      // Interactive diagrams shared by several teaching parts (structured JSON, never HTML).
      diagrams: jsonb('diagrams').$type<unknown[]>().notNull().default(sql`'[]'::jsonb`),
      // Optional teacher-authored flowchart (text with ->) and teaching story, used when generating parts.
      teacherFlow: text('teacher_flow').notNull().default(''),
      teacherStory: text('teacher_story').notNull().default(''),
      // Extra AI questions a learner may ask in this lesson (not counting CHECK / scored answers).
      askLimit: integer('ask_limit').notNull().default(20),
      narrationVoice: text('narration_voice'), // null = the course's voice
      // Optional: when learners should have finished this lesson (shown to them and used by the assistant to plan their day).
      dueAt: timestamp('due_at', { withTimezone: true }),
      generatedAt: timestamp('generated_at', { withTimezone: true }),
      createdAt: createdAt(),
      updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [index('course_lessons_course_position_idx').on(t.courseId, t.position)],
  )
  .enableRLS();

export interface PartVisual {
  documentId: string;
  unit: number; // 1-based page / slide / lesson; 1 for images
  kind: 'pdf' | 'docx' | 'pptx' | 'txt' | 'png' | 'jpeg' | 'webp' | 'gif';
  caption: string;
}

export interface PartOption {
  id: string;
  text: string;
}

/**
 * One interactive step of a lesson. Student-visible fields and private grading fields
 * (expected_answer, correct_option_id, rubric) live in separate columns so student-facing
 * response schemas can never include the private ones by accident.
 */
export const teachingParts = app
  .table(
    'teaching_parts',
    {
      id: id(),
      lessonId: uuid('lesson_id')
        .notNull()
        .references(() => courseLessons.id, { onDelete: 'cascade' }),
      position: integer('position').notNull(),
      // Stable identity across drafts, reordering and regeneration (row ids change when a draft is saved).
      // Unique within the lesson; part videos attach to it.
      partKey: text('part_key').notNull().default(sql`gen_random_uuid()::text`),
      type: text('type').notNull(),
      title: text('title').notNull().default(''),
      content: text('content').notNull().default(''),
      narration: text('narration').notNull().default(''),
      question: text('question'),
      options: jsonb('options').$type<PartOption[]>(),
      interactionRequired: boolean('interaction_required').notNull().default(false),
      hint: text('hint'),
      correctFeedback: text('correct_feedback'),
      incorrectFeedback: text('incorrect_feedback'),
      objectives: jsonb('objectives').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
      citations: jsonb('citations').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
      maxAttempts: integer('max_attempts').notNull().default(3),
      allowSkip: boolean('allow_skip').notNull().default(true),
      // The student answers with a file (max 1 MB each); enforced when student answers land.
      attachmentRequired: boolean('attachment_required').notNull().default(false),
      // Reference pages/images shown on screen while this part is narrated (validated against the lesson's references).
      visuals: jsonb('visuals').$type<PartVisual[]>().notNull().default(sql`'[]'::jsonb`),
      // 1-based indexes of earlier questions whose answers the tutor adapts this part to at lesson time.
      usesAnswers: jsonb('uses_answers').$type<number[]>().notNull().default(sql`'[]'::jsonb`),
      // Which shared lesson diagram (and nodes/edges) this part narrates; null when it has none.
      diagramFocus: jsonb('diagram_focus').$type<Record<string, unknown> | null>(),
      // What students see when the part has both: 'diagram' or 'visual' (its reference image/page); null = automatic.
      material: text('material').$type<'diagram' | 'visual'>(),
      // Private: never serialized to students.
      expectedAnswer: text('expected_answer'),
      correctOptionId: text('correct_option_id'),
      rubric: text('rubric'),
      aiGenerated: boolean('ai_generated').notNull().default(false),
      approved: boolean('approved').notNull().default(false),
      createdAt: createdAt(),
      updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [index('teaching_parts_lesson_position_idx').on(t.lessonId, t.position)],
  )
  .enableRLS();

/** Long-running work (generation, ingestion). Executed by pg-boss; this row is the user-visible status. */
export const jobs = app
  .table(
    'jobs',
    {
      id: id(),
      kind: text('kind').notNull(), // lesson.generate | …
      ownerId: uuid('owner_id')
        .notNull()
        .references(() => users.id, { onDelete: 'cascade' }),
      targetId: uuid('target_id').notNull(),
      status: text('status').notNull().default('queued'), // queued | running | succeeded | failed | cancelled
      attempts: integer('attempts').notNull().default(0),
      errorCode: text('error_code'),
      phase: text('phase'), // indexing | generating
      idempotencyKey: text('idempotency_key'),
      createdAt: createdAt(),
      updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
      index('jobs_target_idx').on(t.targetId, t.createdAt),
      index('jobs_owner_idx').on(t.ownerId),
      uniqueIndex('jobs_owner_idempotency_uq').on(t.ownerId, t.idempotencyKey),
    ],
  )
  .enableRLS();

/** pgvector lives in the `extensions` schema (Supabase convention), so the type is schema-qualified. */
export const EMBEDDING_DIMS = 768;
const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });
const vector = customType<{ data: number[]; driverData: string }>({
  dataType: () => `extensions.vector(${EMBEDDING_DIMS})`,
  toDriver: (v) => `[${v.join(',')}]`,
  fromDriver: (v) => JSON.parse(v) as number[],
});

/**
 * A teacher's reference file for one course. The raw upload is kept only until extraction
 * (`content` is cleared afterwards); what remains is the extracted text per unit
 * (PDF page, PPTX slide, DOCX heading lesson, TXT paragraph lesson).
 */
export const courseDocuments = app
  .table(
    'course_documents',
    {
      id: id(),
      courseId: uuid('course_id')
        .notNull()
        .references(() => courses.id, { onDelete: 'cascade' }),
      uploadedBy: uuid('uploaded_by')
        .notNull()
        .references(() => users.id, { onDelete: 'cascade' }),
      fileName: text('file_name').notNull(),
      kind: text('kind').notNull(), // pdf | docx | pptx | txt
      sizeBytes: integer('size_bytes').notNull(),
      sha256: text('sha256').notNull(),
      status: text('status').notNull().default('processing'), // processing | ready | failed
      errorCode: text('error_code'),
      unitCount: integer('unit_count').notNull().default(0),
      unitLabels: jsonb('unit_labels').$type<string[] | null>(),
      units: jsonb('units').$type<string[]>(),
      // What each page/slide shows (its pictures, read by the vision model), per unit; null = not read (yet).
      // Cached so a visual is analysed once: PPTX slides and GIFs at upload, PDF pages the first time a lesson shows them.
      visualNotes: jsonb('visual_notes').$type<(string | null)[] | null>(),
      flagged: boolean('flagged').notNull().default(false), // possible prompt-injection text found
      // An illustration AI drew for a lesson part, not a teacher's reference upload.
      aiGenerated: boolean('ai_generated').notNull().default(false),
      // Kept files (images, PDFs) live in the R2 `courses` bucket under storageKey; content only while an upload is
      // being read, or when R2 is not configured.
      content: bytea('content'),
      storageKey: text('storage_key'),
      createdAt: createdAt(),
      updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [index('course_documents_course_idx').on(t.courseId, t.createdAt)],
  )
  .enableRLS();

/** A course's logo and banner images: uploaded by the teacher or drawn by AI. Kept apart so course lists never load the bytes. */
export const courseImages = app
  .table(
    'course_images',
    {
      courseId: uuid('course_id')
        .notNull()
        .references(() => courses.id, { onDelete: 'cascade' }),
      slot: text('slot').notNull(), // logo | banner
      kind: text('kind').notNull(), // png | jpeg | webp
      source: text('source').notNull(), // upload | ai
      // Held in the R2 `courses` bucket under storageKey (uploaded and AI-drawn). content is only leftover rows awaiting `images:to-r2`.
      content: bytea('content'),
      storageKey: text('storage_key'),
      updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [primaryKey({ columns: [t.courseId, t.slot] })],
  )
  .enableRLS();

/**
 * Lesson parts embedded for the assistant's retrieval (RAG over course content). Filled on demand the first time a
 * chat needs them; `content_hash` says when a part changed and must be embedded again.
 */
export const partEmbeddings = app
  .table(
  'part_embeddings',
  {
    partId: uuid('part_id')
      .primaryKey()
      .references(() => teachingParts.id, { onDelete: 'cascade' }),
    courseId: uuid('course_id')
      .notNull()
      .references(() => courses.id, { onDelete: 'cascade' }),
    embeddingModel: text('embedding_model').notNull(),
    contentHash: text('content_hash').notNull(),
    embedding: vector('embedding').notNull(),
  },
  (t) => [index('part_embeddings_course_idx').on(t.courseId)],
  )
  .enableRLS();

/** Embedded chunks. Rows exist only for units inside some lesson's selected range. */
export const documentChunks = app
  .table(
    'document_chunks',
    {
      id: id(),
      courseId: uuid('course_id')
        .notNull()
        .references(() => courses.id, { onDelete: 'cascade' }),
      documentId: uuid('document_id')
        .notNull()
        .references(() => courseDocuments.id, { onDelete: 'cascade' }),
      unit: integer('unit').notNull(), // 1-based page / slide / lesson
      chunkIndex: integer('chunk_index').notNull(),
      content: text('content').notNull(),
      embeddingModel: text('embedding_model').notNull(),
      embedding: vector('embedding').notNull(),
      createdAt: createdAt(),
    },
    (t) => [
      uniqueIndex('document_chunks_unit_uq').on(t.documentId, t.embeddingModel, t.unit, t.chunkIndex),
      index('document_chunks_course_idx').on(t.courseId),
    ],
  )
  .enableRLS();

/** Which documents (and which unit range of each) a lesson is built from. */
export const lessonReferences = app
  .table(
    'lesson_references',
    {
      lessonId: uuid('lesson_id')
        .notNull()
        .references(() => courseLessons.id, { onDelete: 'cascade' }),
      documentId: uuid('document_id')
        .notNull()
        .references(() => courseDocuments.id, { onDelete: 'cascade' }),
      fromUnit: integer('from_unit').notNull(),
      toUnit: integer('to_unit').notNull(),
      // Per lesson: shown to students while the related narration plays. Off = AI knowledge only.
      showDuringExplanation: boolean('show_during_explanation').notNull().default(false),
      createdAt: createdAt(),
    },
    (t) => [primaryKey({ columns: [t.lessonId, t.documentId] }), index('lesson_references_document_idx').on(t.documentId)],
  )
  .enableRLS();

/** A lesson's assessment. Created by the teacher (manually, or by AI on explicit request); always a draft until published. */
export const assessments = app
  .table(
    'assessments',
    {
      id: id(),
      courseId: uuid('course_id')
        .notNull()
        .references(() => courses.id, { onDelete: 'cascade' }),
      lessonId: uuid('lesson_id')
        .notNull()
        .references(() => courseLessons.id, { onDelete: 'cascade' }),
      title: text('title').notNull(),
      instructions: text('instructions').notNull().default(''),
      source: text('source').notNull(), // manual | ai
      // What the teacher asked the AI for (count, question types); null for manual assessments.
      generationSpec: jsonb('generation_spec').$type<{ questionCount: number; types: string[]; lessonPlan?: string } | null>(),
      status: text('status').notNull().default('draft'), // generating | draft | published | failed
      lastError: text('last_error'),
      createdAt: createdAt(),
      updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [index('assessments_lesson_idx').on(t.lessonId, t.createdAt), index('assessments_course_idx').on(t.courseId)],
  )
  .enableRLS();

/** Assessment question. Answer key and rubric are private columns, never serialized to students. */
export const assessmentQuestions = app
  .table(
    'assessment_questions',
    {
      id: id(),
      assessmentId: uuid('assessment_id')
        .notNull()
        .references(() => assessments.id, { onDelete: 'cascade' }),
      position: integer('position').notNull(),
      type: text('type').notNull(), // multiple_choice | true_false | short_answer | essay
      prompt: text('prompt').notNull().default(''),
      options: jsonb('options').$type<PartOption[]>(),
      points: integer('points').notNull().default(1),
      // Private.
      correctOptionId: text('correct_option_id'),
      expectedAnswer: text('expected_answer'),
      rubric: text('rubric'),
      createdAt: createdAt(),
      updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [      index('assessment_questions_assessment_idx').on(t.assessmentId, t.position)],
  )
  .enableRLS();

/** Per-user removals of catalog prompts. Generation still uses the built-in templates. */
export const promptHides = app
  .table(
    'prompt_hides',
    {
      userId: uuid('user_id')
        .notNull()
        .references(() => users.id, { onDelete: 'cascade' }),
      promptId: text('prompt_id').notNull(),
      createdAt: createdAt(),
    },
    (t) => [primaryKey({ columns: [t.userId, t.promptId] }), index('prompt_hides_user_idx').on(t.userId)],
  )
  .enableRLS();

/**
 * Narration audio cache. Key = sha256(course | model | voice | text): entries are never shared across courses.
 * ponytail: WAV in bytea (~1 MB per 20 s); move to private object storage when the table grows.
 */
/**
 * A teacher's cloned narration voice. Only the provider's voice id is kept: the recordings go straight to
 * the provider and are never stored here. Deleting the row (or the user) must also delete the provider voice.
 */
export const voiceProfiles = app
  .table('voice_profiles', {
    userId: uuid('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    providerVoiceId: text('provider_voice_id').notNull(),
    modelId: text('model_id').notNull(),
    consentLocale: text('consent_locale').notNull(),
    createdAt: createdAt(),
  })
  .enableRLS();

export const ttsAudio = app
  .table(
    'tts_audio',
    {
      key: text('key').primaryKey(),
      courseId: uuid('course_id')
        .notNull()
        .references(() => courses.id, { onDelete: 'cascade' }),
      // Clips made for a lesson are removed with it and replaced when it is regenerated.
      lessonId: uuid('lesson_id').references(() => courseLessons.id, { onDelete: 'cascade' }),
      modelId: text('model_id').notNull(),
      // In the database when no object storage is configured; otherwise in R2 under storageKey.
      audio: bytea('audio'),
      storageKey: text('storage_key'),
      createdAt: createdAt(),
    },
    (t) => [index('tts_audio_course_idx').on(t.courseId), index('tts_audio_lesson_idx').on(t.lessonId)],
  )
  .enableRLS();

/**
 * A learner's journey through a course with the live tutor. kind=preview is a teacher's isolated student-style
 * session (never counts as progress or grades); kind=student is a real learner. Position and memory live here so
 * learning resumes where it stopped.
 */
export const learningSessions = app
  .table(
    'learning_sessions',
    {
      id: id(),
      userId: uuid('user_id')
        .notNull()
        .references(() => users.id, { onDelete: 'cascade' }),
      courseId: uuid('course_id')
        .notNull()
        .references(() => courses.id, { onDelete: 'cascade' }),
      kind: text('kind').notNull(), // preview | student
      // preview only: 'draft' plays the lesson's draft under review; otherwise saved parts.
      source: text('source').notNull().default('saved'), // draft | saved
      lessonId: uuid('lesson_id')
        .notNull()
        .references(() => courseLessons.id, { onDelete: 'cascade' }),
      partIndex: integer('part_index').notNull().default(0),
      // Single-part preview: the session ends after this part instead of continuing.
      onlyPart: integer('only_part'),
      // Re-explanations of the current part; bounded so the tutor cannot loop forever.
      attempts: integer('attempts').notNull().default(0),
      // Extra AI questions used in this lesson; askLimit is snapshotted from the lesson at start / advance.
      asks: integer('asks').notNull().default(0),
      askLimit: integer('ask_limit').notNull().default(20),
      // LearnerMemory: understood concepts, misconceptions, preferences, answers.
      memory: jsonb('memory').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
      status: text('status').notNull().default('active'), // active | finished
      // Bumped on every turn: a request carrying an older version is stale and rejected.
      version: integer('version').notNull().default(0),
      // The current part is finished and its video is being shown before the lesson moves on.
      videoStage: boolean('video_stage').notNull().default(false),
      createdAt: createdAt(),
      updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
      index('learning_sessions_user_course_idx').on(t.userId, t.courseId, t.kind, t.updatedAt),
      index('learning_sessions_lesson_idx').on(t.lessonId),
      // One journey per member and course: concurrent "learn" calls must not fork their progress.
      uniqueIndex('learning_sessions_student_uq').on(t.userId, t.courseId).where(sql`${t.kind} = 'student'`),
    ],
  )
  .enableRLS();

export const learningMessages = app
  .table(
    'learning_messages',
    {
      id: id(),
      sessionId: uuid('session_id')
        .notNull()
        .references(() => learningSessions.id, { onDelete: 'cascade' }),
      role: text('role').notNull(), // tutor | learner
      text: text('text').notNull(),
      narration: text('narration').notNull().default(''),
      lessonId: uuid('lesson_id').notNull(),
      partIndex: integer('part_index').notNull(),
      // tutor only: diagram focus/visual highlights to sync with this message.
      highlights: jsonb('highlights').$type<Record<string, unknown> | null>(),
      // learner only: client-generated id, so a retried request is answered once.
      clientTurnId: text('client_turn_id'),
      createdAt: createdAt(),
    },
    (t) => [index('learning_messages_session_idx').on(t.sessionId, t.createdAt), uniqueIndex('learning_messages_turn_uq').on(t.sessionId, t.clientTurnId)],
  )
  .enableRLS();

/**
 * A teaching part's video. The file lives in private object storage (never in the database); this row holds its
 * metadata. Attached to the part's stable key, so it survives draft edits, reordering and regeneration.
 * Separate from reference documents (RAG) and student answer attachments.
 */
export const partVideos = app
  .table(
    'part_videos',
    {
      id: id(),
      courseId: uuid('course_id')
        .notNull()
        .references(() => courses.id, { onDelete: 'cascade' }),
      lessonId: uuid('lesson_id')
        .notNull()
        .references(() => courseLessons.id, { onDelete: 'cascade' }),
      partKey: text('part_key').notNull(),
      storageKey: text('storage_key').notNull(),
      // Resumable upload handle while uploading (driver-specific); null once ready.
      uploadHandle: text('upload_handle'),
      fileName: text('file_name').notNull(),
      mimeType: text('mime_type').notNull(),
      sizeBytes: integer('size_bytes').notNull(),
      receivedBytes: integer('received_bytes').notNull().default(0),
      status: text('status').notNull().default('uploading'), // uploading | ready
      // Learners must watch it to the end (or hit a playback failure) before the lesson moves on.
      required: boolean('required').notNull().default(false),
      captionsVtt: text('captions_vtt'),
      uploadedBy: uuid('uploaded_by').references(() => users.id, { onDelete: 'set null' }),
      createdAt: createdAt(),
      updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [index('part_videos_lesson_part_idx').on(t.lessonId, t.partKey, t.status), index('part_videos_course_idx').on(t.courseId)],
  )
  .enableRLS();

/** How far a learner got in a part video, per lesson session (previews never touch student progress). */
export const learningVideoProgress = app
  .table(
    'learning_video_progress',
    {
      sessionId: uuid('session_id')
        .notNull()
        .references(() => learningSessions.id, { onDelete: 'cascade' }),
      videoId: uuid('video_id')
        .notNull()
        .references(() => partVideos.id, { onDelete: 'cascade' }),
      positionSeconds: real('position_seconds').notNull().default(0),
      durationSeconds: real('duration_seconds').notNull().default(0),
      completed: boolean('completed').notNull().default(false),
      failed: boolean('failed').notNull().default(false),
      updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [primaryKey({ columns: [t.sessionId, t.videoId] }), index('learning_video_progress_video_idx').on(t.videoId)],
  )
  .enableRLS();

/** The caller's private notes on a lesson (clips of parts and material). Never shared across users. */
export const lessonNotes = app
  .table(
    'lesson_notes',
    {
      id: id(),
      userId: uuid('user_id')
        .notNull()
        .references(() => users.id, { onDelete: 'cascade' }),
      lessonId: uuid('lesson_id')
        .notNull()
        .references(() => courseLessons.id, { onDelete: 'cascade' }),
      text: text('text').notNull().default(''),
      items: jsonb('items').$type<unknown[]>().notNull().default(sql`'[]'::jsonb`),
      createdAt: createdAt(),
      updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [uniqueIndex('lesson_notes_user_lesson_uq').on(t.userId, t.lessonId)],
  )
  .enableRLS();

/** A user who joined a course (public join or accepted invite). Their progress lives in a kind=student learning session. */
export const courseMembers = app
  .table(
    'course_members',
    {
      courseId: uuid('course_id')
        .notNull()
        .references(() => courses.id, { onDelete: 'cascade' }),
      userId: uuid('user_id')
        .notNull()
        .references(() => users.id, { onDelete: 'cascade' }),
      // Listed on the member's profile page.
      profileVisible: boolean('profile_visible').notNull().default(false),
      // Set when the membership comes from a class the course is assigned to (null = joined or invited directly).
      classId: uuid('class_id').references((): AnyPgColumn => classes.id, { onDelete: 'cascade' }),
      createdAt: createdAt(),
    },
    (t) => [primaryKey({ columns: [t.courseId, t.userId] }), index('course_members_user_idx').on(t.userId, t.createdAt), index('course_members_class_idx').on(t.classId)],
  )
  .enableRLS();

/** A pending invitation to a course; accepting it makes the user a member and removes the row. */
export const courseInvites = app
  .table(
    'course_invites',
    {
      id: id(),
      courseId: uuid('course_id')
        .notNull()
        .references(() => courses.id, { onDelete: 'cascade' }),
      userId: uuid('user_id')
        .notNull()
        .references(() => users.id, { onDelete: 'cascade' }),
      invitedBy: uuid('invited_by').references(() => users.id, { onDelete: 'set null' }),
      createdAt: createdAt(),
    },
    (t) => [uniqueIndex('course_invites_course_user_uq').on(t.courseId, t.userId), index('course_invites_user_idx').on(t.userId)],
  )
  .enableRLS();

/**
 * Evaluation record of one part in a learner's (kind=student) session: what they answered, how the tutor judged it,
 * attempts, questions asked and skips. Never written for teacher previews. Read by the course owner's assistant.
 */
export const learningResults = app
  .table(
    'learning_results',
    {
      sessionId: uuid('session_id')
        .notNull()
        .references(() => learningSessions.id, { onDelete: 'cascade' }),
      lessonId: uuid('lesson_id')
        .notNull()
        .references(() => courseLessons.id, { onDelete: 'cascade' }),
      partIndex: integer('part_index').notNull(),
      partTitle: text('part_title').notNull().default(''),
      // understood | partial | not_understood | self_reported (pressed "understood") | skipped
      comprehension: text('comprehension'),
      attempts: integer('attempts').notNull().default(0),
      asks: integer('asks').notNull().default(0),
      skipped: boolean('skipped').notNull().default(false),
      // The learner's latest answer to the part's question (clipped).
      answer: text('answer'),
      // The first judged answer to the part's question: true/false; null = not a question part, or not answered yet.
      correct: boolean('correct'),
      // How many times the learner answered the part's question (the first answer is the one `correct` judges).
      answerAttempts: integer('answer_attempts').notNull().default(0),
      updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [primaryKey({ columns: [t.sessionId, t.lessonId, t.partIndex] }), index('learning_results_lesson_idx').on(t.lessonId)],
  )
  .enableRLS();

/**
 * A learner's evaluation for one lesson of their course session: how many of its questions they answered correctly
 * (first answer counts), and the rating given when they finish the lesson.
 */
export const lessonEvaluations = app
  .table(
    'lesson_evaluations',
    {
      sessionId: uuid('session_id')
        .notNull()
        .references(() => learningSessions.id, { onDelete: 'cascade' }),
      lessonId: uuid('lesson_id')
        .notNull()
        .references(() => courseLessons.id, { onDelete: 'cascade' }),
      questions: integer('questions').notNull().default(0),
      // Questions done so far (answered, or their part passed): what an unfinished lesson is evaluated on.
      completedQuestions: integer('completed_questions').notNull().default(0),
      // Explanation parts (no question) done so far, and how many of those were understood: the basis before any
      // question is done, and for lessons without questions.
      completedParts: integer('completed_parts').notNull().default(0),
      understoodParts: integer('understood_parts').notNull().default(0),
      correct: integer('correct').notNull().default(0),
      // excellent | very_good | good | fair; null until the lesson is finished, or when it has no questions.
      rating: text('rating'),
      // Good, advanced questions on the lesson topic the learner asked (a bonus; never lowers the rating).
      advancedQuestions: integer('advanced_questions').notNull().default(0),
      completedAt: timestamp('completed_at', { withTimezone: true }),
      updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [primaryKey({ columns: [t.sessionId, t.lessonId] }), index('lesson_evaluations_lesson_idx').on(t.lessonId)],
  )
  .enableRLS();

/* ───────────── Exercises (teacher → selected learners) ───────────── */

/** A practice exercise a teacher builds with AI for some learners of one course. A draft until assigned. */
export const exercises = app
  .table(
    'exercises',
    {
      id: id(),
      ownerId: uuid('owner_id')
        .notNull()
        .references(() => users.id, { onDelete: 'cascade' }),
      courseId: uuid('course_id')
        .notNull()
        .references(() => courses.id, { onDelete: 'cascade' }),
      // Improvement exercises practise one completed lesson's weaknesses for one learner.
      kind: text('kind').notNull().default('practice'), // practice | improvement | self (a learner's own)
      lessonId: uuid('lesson_id').references(() => courseLessons.id, { onDelete: 'set null' }),
      title: text('title').notNull().default(''),
      description: text('description').notNull(),
      focus: text('focus').notNull().default(''),
      // The teacher's latest change request in the chat (applied at the next generation).
      revision: text('revision').notNull().default(''),
      // Chosen learners; re-checked against course membership when assigned.
      recipients: jsonb('recipients').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
      status: text('status').notNull().default('generating'), // generating | draft | assigned | failed
      // Set by the chat's "assign improvement exercises" pill: assign to the recipients as soon as the questions are written.
      assignOnReady: boolean('assign_on_ready').notNull().default(false),
      lastError: text('last_error'),
      assignedAt: timestamp('assigned_at', { withTimezone: true }),
      createdAt: createdAt(),
      updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [index('exercises_owner_idx').on(t.ownerId, t.createdAt), index('exercises_course_idx').on(t.courseId), index('exercises_lesson_idx').on(t.lessonId)],
  )
  .enableRLS();

/** Exercise question. Answer key and rubric are private columns, never serialized to learners before they answer. */
export const exerciseQuestions = app
  .table(
    'exercise_questions',
    {
      id: id(),
      exerciseId: uuid('exercise_id')
        .notNull()
        .references(() => exercises.id, { onDelete: 'cascade' }),
      position: integer('position').notNull(),
      type: text('type').notNull(), // multiple_choice | true_false | short_answer | essay | matching
      prompt: text('prompt').notNull(),
      options: jsonb('options').$type<PartOption[]>(),
      correctOptionId: text('correct_option_id'),
      // Matching: the pairs (key) and the order the right column is shown in (shuffle[k] = pair shown at k).
      pairs: jsonb('pairs').$type<ExamPair[]>(),
      shuffle: jsonb('shuffle').$type<number[]>(),
      expectedAnswer: text('expected_answer'),
      rubric: text('rubric'),
      hint: text('hint'), // shown after a wrong try; never the answer
      objective: text('objective').notNull().default(''), // the learning objective it practises
    },
    (t) => [uniqueIndex('exercise_questions_position_uq').on(t.exerciseId, t.position)],
  )
  .enableRLS();

/** One learner's run through an exercise: where they are (resume point) and their score. */
export const exerciseAssignments = app
  .table(
    'exercise_assignments',
    {
      id: id(),
      exerciseId: uuid('exercise_id')
        .notNull()
        .references(() => exercises.id, { onDelete: 'cascade' }),
      studentId: uuid('student_id')
        .notNull()
        .references(() => users.id, { onDelete: 'cascade' }),
      status: text('status').notNull().default('assigned'), // assigned | in_progress | completed
      currentIndex: integer('current_index').notNull().default(0),
      // Wrong tries on the current question and the hint shown for the latest one (reset on each new question).
      tries: integer('tries').notNull().default(0),
      hint: text('hint'),
      // The tutor's lead-in for the current question (AI, from the lesson material) and the index it was written for.
      intro: text('intro'),
      introFor: integer('intro_for'),
      score: real('score'), // 0..1 average, set when completed (eventual answers, assisted ones included)
      firstScore: real('first_score'), // 0..1 share right at the first try, set when completed
      startedAt: timestamp('started_at', { withTimezone: true }),
      completedAt: timestamp('completed_at', { withTimezone: true }),
      createdAt: createdAt(),
      updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [uniqueIndex('exercise_assignments_uq').on(t.exerciseId, t.studentId), index('exercise_assignments_student_idx').on(t.studentId, t.createdAt)],
  )
  .enableRLS();

/** A learner's answer to one question, with the (deterministic or AI, provisional) judgement and feedback. */
export const exerciseAnswers = app
  .table(
    'exercise_answers',
    {
      assignmentId: uuid('assignment_id')
        .notNull()
        .references(() => exerciseAssignments.id, { onDelete: 'cascade' }),
      position: integer('position').notNull(),
      answer: text('answer'), // free text, or the chosen option id
      skipped: boolean('skipped').notNull().default(false), // "I can't answer": the answer was shown
      score: real('score').notNull().default(0), // 0..1, the final try
      attempts: integer('attempts').notNull().default(1),
      firstCorrect: boolean('first_correct').notNull().default(false), // right without any help
      feedback: text('feedback').notNull().default(''),
      aiJudged: boolean('ai_judged').notNull().default(false),
      createdAt: createdAt(),
    },
    (t) => [primaryKey({ columns: [t.assignmentId, t.position] })],
  )
  .enableRLS();

/* ───────────── Exams (marked, timed, graded; admin exams form a library organizations clone) ───────────── */

export type ExamPair = { left: string; right: string };
/** A learner's answer: free text, a chosen option id, or for matching the displayed right index chosen per left. */
export type ExamAnswerValue = string | number[];

/** An exam a teacher builds in the chat: a draft until published. The course/lesson link is optional. */
export const exams = app
  .table(
    'exams',
    {
      id: id(),
      ownerId: uuid('owner_id')
        .notNull()
        .references(() => users.id, { onDelete: 'cascade' }),
      courseId: uuid('course_id').references(() => courses.id, { onDelete: 'set null' }),
      lessonId: uuid('lesson_id').references(() => courseLessons.id, { onDelete: 'set null' }),
      title: text('title').notNull(),
      // What the exam covers, in the teacher's words; the AI writes questions from it.
      description: text('description').notNull().default(''),
      language: text('language').$type<'ar' | 'en'>().notNull().default('en'),
      totalMarks: integer('total_marks').notNull(),
      status: text('status').$type<'draft' | 'published'>().notNull().default('draft'),
      dueAt: timestamp('due_at', { withTimezone: true }),
      timeLimitMinutes: integer('time_limit_minutes'),
      maxAttempts: integer('max_attempts').notNull().default(1),
      // Chosen learners; empty with a course = every member of the course.
      recipients: jsonb('recipients').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
      generating: boolean('generating').notNull().default(false),
      // The teacher's latest AI request (what to generate), read by the background job.
      aiRequest: jsonb('ai_request').$type<{ instruction: string; count: number; types: string[]; pool?: number; documentIds?: string[] } | null>(),
      lastError: text('last_error'),
      // The library exam this one was cloned from.
      sourceExamId: uuid('source_exam_id'),
      publishedAt: timestamp('published_at', { withTimezone: true }),
      createdAt: createdAt(),
      updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [index('exams_owner_idx').on(t.ownerId, t.createdAt), index('exams_course_idx').on(t.courseId)],
  )
  .enableRLS();

/** Exam question. Keys (correct option, pairs order, expected answer, rubric) are private: never sent to learners before results. */
export const examQuestions = app
  .table(
    'exam_questions',
    {
      id: id(),
      examId: uuid('exam_id')
        .notNull()
        .references(() => exams.id, { onDelete: 'cascade' }),
      position: integer('position').notNull(),
      type: text('type').$type<'free_text' | 'multiple_choice' | 'matching'>().notNull(),
      prompt: text('prompt').notNull(),
      marks: integer('marks').notNull(),
      options: jsonb('options').$type<PartOption[]>(),
      correctOptionId: text('correct_option_id'),
      // Matching: the correct pairs, and the order the right column is shown in (shuffle[k] = pair index shown at k).
      pairs: jsonb('pairs').$type<ExamPair[]>(),
      shuffle: jsonb('shuffle').$type<number[]>(),
      expectedAnswer: text('expected_answer'),
      rubric: text('rubric'),
      // What it assesses, for weaknesses by lesson and topic.
      lessonId: uuid('lesson_id').references(() => courseLessons.id, { onDelete: 'set null' }),
      topic: text('topic').notNull().default(''),
      source: text('source').$type<'manual' | 'ai'>().notNull().default('manual'),
    },
    (t) => [index('exam_questions_exam_idx').on(t.examId, t.position)],
  )
  .enableRLS();

/** One learner's attempt. `endsAt`: the time limit or due date, whichever comes first (null = no limit). */
export const examAttempts = app
  .table(
    'exam_attempts',
    {
      id: id(),
      examId: uuid('exam_id')
        .notNull()
        .references(() => exams.id, { onDelete: 'cascade' }),
      studentId: uuid('student_id')
        .notNull()
        .references(() => users.id, { onDelete: 'cascade' }),
      number: integer('number').notNull(),
      status: text('status').$type<'in_progress' | 'grading' | 'graded'>().notNull().default('in_progress'),
      startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
      endsAt: timestamp('ends_at', { withTimezone: true }),
      submittedAt: timestamp('submitted_at', { withTimezone: true }),
      score: real('score'),
      maxScore: integer('max_score').notNull(),
      // AI-graded or ungraded answers wait for the teacher; until then their marks are provisional.
      needsReview: boolean('needs_review').notNull().default(false),
      reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    },
    (t) => [uniqueIndex('exam_attempts_uq').on(t.examId, t.studentId, t.number), index('exam_attempts_student_idx').on(t.studentId, t.startedAt)],
  )
  .enableRLS();

/** A learner's answer to one question and its marks: auto (choice, matching), ai (provisional) or teacher. */
export const examAnswers = app
  .table(
    'exam_answers',
    {
      attemptId: uuid('attempt_id')
        .notNull()
        .references(() => examAttempts.id, { onDelete: 'cascade' }),
      questionId: uuid('question_id')
        .notNull()
        .references(() => examQuestions.id, { onDelete: 'cascade' }),
      answer: jsonb('answer').$type<ExamAnswerValue>(),
      marks: real('marks'), // null = not graded yet
      feedback: text('feedback').notNull().default(''),
      gradedBy: text('graded_by').$type<'auto' | 'ai' | 'teacher'>(),
      aiMarks: real('ai_marks'),
      updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [primaryKey({ columns: [t.attemptId, t.questionId] }), index('exam_answers_question_idx').on(t.questionId)],
  )
  .enableRLS();

/* ───────────── Notifications and one-to-one messages ───────────── */

/** In-app notification. `kind` picks the wording on the client; `text` is the one variable (a title or a name). */
export const notifications = app
  .table(
    'notifications',
    {
      id: id(),
      userId: uuid('user_id')
        .notNull()
        .references(() => users.id, { onDelete: 'cascade' }),
      kind: text('kind').notNull(), // exercise_assigned | course_invite | message | organization_invite | course_assigned | class_invite
      targetId: uuid('target_id').notNull(),
      text: text('text').notNull().default(''),
      readAt: timestamp('read_at', { withTimezone: true }),
      createdAt: createdAt(),
    },
    (t) => [index('notifications_user_idx').on(t.userId, t.createdAt)],
  )
  .enableRLS();

/** A one-to-one conversation between a course owner and a learner of one of their courses. */
export const directThreads = app
  .table(
    'direct_threads',
    {
      id: id(),
      teacherId: uuid('teacher_id')
        .notNull()
        .references(() => users.id, { onDelete: 'cascade' }),
      studentId: uuid('student_id')
        .notNull()
        .references(() => users.id, { onDelete: 'cascade' }),
      teacherReadAt: timestamp('teacher_read_at', { withTimezone: true }),
      studentReadAt: timestamp('student_read_at', { withTimezone: true }),
      lastMessageAt: timestamp('last_message_at', { withTimezone: true }).notNull().defaultNow(),
      createdAt: createdAt(),
    },
    (t) => [uniqueIndex('direct_threads_pair_uq').on(t.teacherId, t.studentId), index('direct_threads_student_idx').on(t.studentId)],
  )
  .enableRLS();

export const directMessages = app
  .table(
    'direct_messages',
    {
      id: id(),
      threadId: uuid('thread_id')
        .notNull()
        .references(() => directThreads.id, { onDelete: 'cascade' }),
      senderId: uuid('sender_id')
        .notNull()
        .references(() => users.id, { onDelete: 'cascade' }),
      body: text('body').notNull(),
      createdAt: createdAt(),
    },
    (t) => [index('direct_messages_thread_idx').on(t.threadId, t.createdAt), index('direct_messages_sender_idx').on(t.senderId)],
  )
  .enableRLS();

/**
 * Teachers linked to an organization account. An organization links an existing teacher by request (`pending` until the teacher
 * accepts) or creates the teacher's account itself (`active` at once).
 */
export const organizationTeachers = app
  .table(
    'organization_teachers',
    {
      organizationId: uuid('organization_id')
        .notNull()
        .references(() => users.id, { onDelete: 'cascade' }),
      teacherId: uuid('teacher_id')
        .notNull()
        .references(() => users.id, { onDelete: 'cascade' }),
      status: text('status').$type<'pending' | 'active'>().notNull(),
      createdAt: createdAt(),
    },
    (t) => [primaryKey({ columns: [t.organizationId, t.teacherId] }), index('organization_teachers_teacher_idx').on(t.teacherId)],
  )
  .enableRLS();

/**
 * Teachers an organization assigned to one of its courses. `teacher`: teaches it (learners, invites, exercises, messages);
 * `editor`: may also change its settings and content. Only active linked teachers of the owning organization get a row.
 */
export const courseStaff = app
  .table(
    'course_staff',
    {
      courseId: uuid('course_id')
        .notNull()
        .references(() => courses.id, { onDelete: 'cascade' }),
      userId: uuid('user_id')
        .notNull()
        .references(() => users.id, { onDelete: 'cascade' }),
      role: text('role').$type<'teacher' | 'editor'>().notNull(),
      createdAt: createdAt(),
    },
    (t) => [primaryKey({ columns: [t.courseId, t.userId] }), index('course_staff_user_idx').on(t.userId)],
  )
  .enableRLS();

/** An organization's class of students. Courses assigned to a class are open to its active students. */
export const classes = app
  .table(
    'classes',
    {
      id: id(),
      organizationId: uuid('organization_id')
        .notNull()
        .references(() => users.id, { onDelete: 'cascade' }),
      name: text('name').notNull(),
      createdAt: createdAt(),
    },
    (t) => [uniqueIndex('classes_organization_name_uq').on(t.organizationId, t.name)],
  )
  .enableRLS();

/** A student in a class: `pending` until the student accepts the request, `active` when the organization created the account. */
export const classStudents = app
  .table(
    'class_students',
    {
      classId: uuid('class_id')
        .notNull()
        .references(() => classes.id, { onDelete: 'cascade' }),
      studentId: uuid('student_id')
        .notNull()
        .references(() => users.id, { onDelete: 'cascade' }),
      status: text('status').$type<'pending' | 'active'>().notNull(),
      createdAt: createdAt(),
    },
    (t) => [primaryKey({ columns: [t.classId, t.studentId] }), index('class_students_student_idx').on(t.studentId)],
  )
  .enableRLS();

/** An organization course assigned to a class: every active student of the class becomes a member (course_members.class_id). */
export const classCourses = app
  .table(
    'class_courses',
    {
      classId: uuid('class_id')
        .notNull()
        .references(() => classes.id, { onDelete: 'cascade' }),
      courseId: uuid('course_id')
        .notNull()
        .references(() => courses.id, { onDelete: 'cascade' }),
      createdAt: createdAt(),
    },
    (t) => [primaryKey({ columns: [t.classId, t.courseId] }), index('class_courses_course_idx').on(t.courseId)],
  )
  .enableRLS();
