import { z } from 'zod';

const csv = z
  .string()
  .transform((s) => s.split(',').map((x) => x.trim()).filter(Boolean));

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    HOST: z.string().default('0.0.0.0'),
    PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    // Exact origins allowed to call the API with credentials. Never "*".
    CORS_ORIGINS: csv.default(['http://localhost:3000']),
    // Only enable behind a proxy you control, or client IPs (rate limits, audit logs) can be spoofed.
    TRUST_PROXY: z.stringbool().default(false),
    RATE_LIMIT_MAX: z.coerce.number().int().positive().default(300),
    // Hosted project URL (https://xxxx.supabase.co). Empty locally when using Docker Postgres.
    SUPABASE_URL: z.union([z.url(), z.literal('')]).default(''),
    // Publishable (anon) key. Never a service_role secret. Empty when unused.
    SUPABASE_PUBLISHABLE_KEY: z.string().default(''),
    // Part videos live in private object storage. supabase = Supabase Storage (needs the server-only secret key);
    // local = a private folder for development (refused in production).
    /** Unset: local disk in development, Supabase Storage in production (missing credentials until the key is set). */
    MEDIA_STORAGE: z.enum(['supabase', 'local']).optional(),
    // Server-only Supabase secret key, used only for Storage. Never sent to the browser, logs or prompts.
    SUPABASE_SECRET_KEY: z.string().default(''),
    MEDIA_BUCKET: z.string().regex(/^[a-z0-9-]{3,63}$/).default('part-videos'),
    MEDIA_LOCAL_DIR: z.string().default('.data/media'),
    // Narration clips in Cloudflare R2 (S3 API). All four empty = clips stay in the database.
    // Server-only credentials: never sent to the browser, logs or prompts.
    R2_ENDPOINT: z.union([z.url({ protocol: /^https$/ }), z.literal('')]).default(''),
    R2_BUCKET: z.string().regex(/^[a-z0-9-]{3,63}$/).default('speeches'),
    // The courses bucket's S3 API URL, bucket included: https://<account>.r2.cloudflarestorage.com/courses. Course
    // logos/banners and lesson files live there (same R2 credentials). Empty: not configured.
    R2_COURSES_S3_URL: z
      .union([z.url({ protocol: /^https$/ }).refine((u) => /^\/[a-z0-9-]{3,63}\/?$/.test(new URL(u).pathname), 'must end with /<bucket>'), z.literal('')])
      .default('')
      .transform((u) => (u ? { endpoint: new URL(u).origin, bucket: new URL(u).pathname.replace(/\//g, '') } : { endpoint: '', bucket: '' })),
    // Public address of the courses bucket (r2.dev or a custom domain). Set: logos and banners load from it directly;
    // lesson files keep short-lived signed links. Empty: everything uses signed links.
    R2_COURSES_PUBLIC_URL: z.union([z.url({ protocol: /^https$/ }).transform((u) => u.replace(/\/+$/, '')), z.literal('')]).default(''),
    R2_ACCESS_KEY_ID: z.string().default(''),
    R2_SECRET_ACCESS_KEY: z.string().default(''),
    MEDIA_MAX_VIDEO_MB: z.coerce.number().int().min(1).max(2048).default(500),
    // Supabase: use the direct connection (IPv6) or the shared pooler in *session* mode (port 5432, IPv4).
    DATABASE_URL: z.string().default('postgres://mo3alimi:mo3alimi_dev_only@127.0.0.1:5433/mo3alimi'),
    // verify = TLS with certificate verification (Supabase: set DATABASE_CA_CERT to the downloaded CA file).
    // no-verify = TLS without verification (development only). disable = local Docker.
    DATABASE_SSL: z.enum(['disable', 'verify', 'no-verify']).default('disable'),
    DATABASE_CA_CERT: z.string().default(''),
    // Public URL of the frontend; used to build password-reset links.
    APP_URL: z.url().default('http://localhost:3000'),
    SESSION_TTL_HOURS: z.coerce.number().int().positive().default(24 * 7),
    // LLM credentials: backend env only. Empty = provider shows "missing credentials".
    GEMINI_API_KEY: z.string().default(''),
    GEMINI_MODEL: z.string().default(''),
    GEMINI_EMBEDDING_MODEL: z.string().default(''),
    // Narration voice. Empty = server TTS off; the app then offers the device voice instead.
    GEMINI_TTS_MODEL: z.string().default(''),
    // Lesson illustrations for parts without an image or page. Empty = image generation off.
    GEMINI_IMAGE_MODEL: z.string().default(''),
    GEMINI_TTS_VOICE: z.string().regex(/^[A-Za-z]{2,40}$/).default('Kore'),
    OPENAI_API_KEY: z.string().default(''),
    OPENAI_MODEL: z.string().default(''),
    AI_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
    // Background jobs (lesson generation): long structured outputs. Interactive calls keep AI_TIMEOUT_MS.
    AI_JOB_TIMEOUT_MS: z.coerce.number().int().positive().default(180_000),
    AI_DAILY_TOKENS_PER_USER: z.coerce.number().int().positive().default(300_000),
    // Optional USD prices per 1M tokens for cost estimates, e.g. "gemini-flash:0.3:2.5,gpt-sol:1.25:10".
    AI_PRICING: z.string().default(''),
    GUEST_MESSAGE_LIMIT: z.coerce.number().int().min(0).default(5),
    GUEST_IP_DAILY_LIMIT: z.coerce.number().int().min(0).default(100),
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === 'production' && env.DATABASE_SSL !== 'verify') {
      ctx.addIssue({ code: 'custom', path: ['DATABASE_SSL'], message: 'Production requires DATABASE_SSL=verify' });
    }
    for (const origin of env.CORS_ORIGINS) {
      if (origin === '*' || (env.NODE_ENV === 'production' && !origin.startsWith('https://'))) {
        ctx.addIssue({ code: 'custom', path: ['CORS_ORIGINS'], message: `Disallowed origin: ${origin}` });
      }
    }
    if (env.NODE_ENV === 'production' && env.MEDIA_STORAGE === 'local') {
      ctx.addIssue({ code: 'custom', path: ['MEDIA_STORAGE'], message: 'Production stores media in object storage (supabase), never on local disk' });
    }
    if (Boolean(env.SUPABASE_URL) !== Boolean(env.SUPABASE_PUBLISHABLE_KEY)) {
      ctx.addIssue({
        code: 'custom',
        path: [env.SUPABASE_URL ? 'SUPABASE_PUBLISHABLE_KEY' : 'SUPABASE_URL'],
        message: 'SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY must both be set or both empty',
      });
    }
  });

export type Env = z.infer<typeof schema>;

/** Fails fast at startup; messages name the variable, never its value. */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const result = schema.safeParse(source);
  if (!result.success) {
    throw new Error(`Invalid environment configuration:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}
