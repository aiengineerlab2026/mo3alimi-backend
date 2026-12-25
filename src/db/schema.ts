import { sql } from 'drizzle-orm';
import {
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
export const roleEnum = app.enum('role', ['admin', 'teacher', 'student']);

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
      // Narration voice: 'auto' (the owner's cloned voice when they have one), 'mine', or a prebuilt voice name.
      narrationVoice: text('narration_voice').notNull().default('auto'),
      // TTS locale for the course language ('' = the language's default, e.g. ar-XA Modern Standard Arabic).
      narrationAccent: text('narration_accent').notNull().default(''),
      // Audience and teaching settings (AudienceSettings); sections inherit them. {} on courses created before them.
      audience: jsonb('audience').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
      status: text('status').notNull().default('draft'), // draft | published
      createdAt: createdAt(),
      updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [index('courses_owner_created_idx').on(t.ownerId, t.createdAt)],
  )
  .enableRLS();

export const courseSections = app
  .table(
    'course_sections',
    {
      id: id(),
      courseId: uuid('course_id')
        .notNull()
        .references(() => courses.id, { onDelete: 'cascade' }),
      position: integer('position').notNull(),
      title: text('title').notNull().default(''),
      targetAudience: text('target_audience').notNull().default(''), // '' inherits the course audience
      // Section-level AudienceOverride: absent keys inherit the course settings.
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
      // Extra AI questions a learner may ask in this section (not counting CHECK / scored answers).
      askLimit: integer('ask_limit').notNull().default(20),
      narrationVoice: text('narration_voice'), // null = the course's voice
      generatedAt: timestamp('generated_at', { withTimezone: true }),
      createdAt: createdAt(),
      updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [index('course_sections_course_position_idx').on(t.courseId, t.position)],
  )
  .enableRLS();

export interface PartVisual {
  documentId: string;
  unit: number; // 1-based page / slide / section; 1 for images
  kind: 'pdf' | 'docx' | 'pptx' | 'txt' | 'png' | 'jpeg' | 'webp';
  caption: string;
}

export interface PartOption {
  id: string;
  text: string;
}

/**
 * One interactive step of a section. Student-visible fields and private grading fields
 * (expected_answer, correct_option_id, rubric) live in separate columns so student-facing
 * response schemas can never include the private ones by accident.
 */
export const teachingParts = app
  .table(
    'teaching_parts',
    {
      id: id(),
      sectionId: uuid('section_id')
        .notNull()
        .references(() => courseSections.id, { onDelete: 'cascade' }),
      position: integer('position').notNull(),
      // Stable identity across drafts, reordering and regeneration (row ids change when a draft is saved).
      // Unique within the section; part videos attach to it.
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
      // Reference pages/images shown on screen while this part is narrated (validated against the section's references).
      visuals: jsonb('visuals').$type<PartVisual[]>().notNull().default(sql`'[]'::jsonb`),
      // 1-based indexes of earlier questions whose answers the tutor adapts this part to at lesson time.
      usesAnswers: jsonb('uses_answers').$type<number[]>().notNull().default(sql`'[]'::jsonb`),
      // Which shared section diagram (and nodes/edges) this part narrates; null when it has none.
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
    (t) => [index('teaching_parts_section_position_idx').on(t.sectionId, t.position)],
  )
  .enableRLS();

/** Long-running work (generation, ingestion). Executed by pg-boss; this row is the user-visible status. */
export const jobs = app
  .table(
    'jobs',
    {
      id: id(),
      kind: text('kind').notNull(), // section.generate | …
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
 * (PDF page, PPTX slide, DOCX heading section, TXT paragraph section).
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
      flagged: boolean('flagged').notNull().default(false), // possible prompt-injection text found
      content: bytea('content'),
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
      content: bytea('content').notNull(),
      updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [primaryKey({ columns: [t.courseId, t.slot] })],
  )
  .enableRLS();

/** Embedded chunks. Rows exist only for units inside some section's selected range. */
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
      unit: integer('unit').notNull(), // 1-based page / slide / section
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

/** Which documents (and which unit range of each) a section is built from. */
export const sectionReferences = app
  .table(
    'section_references',
    {
      sectionId: uuid('section_id')
        .notNull()
        .references(() => courseSections.id, { onDelete: 'cascade' }),
      documentId: uuid('document_id')
        .notNull()
        .references(() => courseDocuments.id, { onDelete: 'cascade' }),
      fromUnit: integer('from_unit').notNull(),
      toUnit: integer('to_unit').notNull(),
      // Per section: shown to students while the related narration plays. Off = AI knowledge only.
      showDuringExplanation: boolean('show_during_explanation').notNull().default(false),
      createdAt: createdAt(),
    },
    (t) => [primaryKey({ columns: [t.sectionId, t.documentId] }), index('section_references_document_idx').on(t.documentId)],
  )
  .enableRLS();

/** A section's assessment. Created by the teacher (manually, or by AI on explicit request); always a draft until published. */
export const assessments = app
  .table(
    'assessments',
    {
      id: id(),
      courseId: uuid('course_id')
        .notNull()
        .references(() => courses.id, { onDelete: 'cascade' }),
      sectionId: uuid('section_id')
        .notNull()
        .references(() => courseSections.id, { onDelete: 'cascade' }),
      title: text('title').notNull(),
      instructions: text('instructions').notNull().default(''),
      source: text('source').notNull(), // manual | ai
      // What the teacher asked the AI for (count, question types); null for manual assessments.
      generationSpec: jsonb('generation_spec').$type<{ questionCount: number; types: string[] } | null>(),
      status: text('status').notNull().default('draft'), // generating | draft | published | failed
      lastError: text('last_error'),
      createdAt: createdAt(),
      updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [index('assessments_section_idx').on(t.sectionId, t.createdAt), index('assessments_course_idx').on(t.courseId)],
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
      modelId: text('model_id').notNull(),
      audio: bytea('audio').notNull(),
      createdAt: createdAt(),
    },
    (t) => [index('tts_audio_course_idx').on(t.courseId)],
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
      // preview only: 'draft' plays the section's draft under review; otherwise saved parts.
      source: text('source').notNull().default('saved'), // draft | saved
      sectionId: uuid('section_id')
        .notNull()
        .references(() => courseSections.id, { onDelete: 'cascade' }),
      partIndex: integer('part_index').notNull().default(0),
      // Single-part preview: the session ends after this part instead of continuing.
      onlyPart: integer('only_part'),
      // Re-explanations of the current part; bounded so the tutor cannot loop forever.
      attempts: integer('attempts').notNull().default(0),
      // Extra AI questions used in this section; askLimit is snapshotted from the section at start / advance.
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
    (t) => [index('learning_sessions_user_course_idx').on(t.userId, t.courseId, t.kind, t.updatedAt), index('learning_sessions_section_idx').on(t.sectionId)],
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
      sectionId: uuid('section_id').notNull(),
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
      sectionId: uuid('section_id')
        .notNull()
        .references(() => courseSections.id, { onDelete: 'cascade' }),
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
    (t) => [index('part_videos_section_part_idx').on(t.sectionId, t.partKey, t.status), index('part_videos_course_idx').on(t.courseId)],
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

/** The caller's private notes on a section (clips of parts and material). Never shared across users. */
export const lessonNotes = app
  .table(
    'lesson_notes',
    {
      id: id(),
      userId: uuid('user_id')
        .notNull()
        .references(() => users.id, { onDelete: 'cascade' }),
      sectionId: uuid('section_id')
        .notNull()
        .references(() => courseSections.id, { onDelete: 'cascade' }),
      text: text('text').notNull().default(''),
      items: jsonb('items').$type<unknown[]>().notNull().default(sql`'[]'::jsonb`),
      createdAt: createdAt(),
      updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [uniqueIndex('lesson_notes_user_section_uq').on(t.userId, t.sectionId)],
  )
  .enableRLS();
