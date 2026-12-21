import { sql } from 'drizzle-orm';
import {
  boolean,
  date,
  index,
  integer,
  jsonb,
  numeric,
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
