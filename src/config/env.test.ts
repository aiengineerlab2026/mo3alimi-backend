import { describe, expect, it } from 'vitest';
import { loadEnv } from './env.js';

describe('loadEnv', () => {
  it('applies safe defaults', () => {
    const env = loadEnv({});
    expect(env.CORS_ORIGINS).toEqual(['http://localhost:3000']);
    expect(env.TRUST_PROXY).toBe(false);
  });

  it('parses comma-separated origins', () => {
    expect(loadEnv({ CORS_ORIGINS: 'https://a.test, https://b.test' }).CORS_ORIGINS).toEqual([
      'https://a.test',
      'https://b.test',
    ]);
  });

  it('rejects wildcard CORS', () => {
    expect(() => loadEnv({ CORS_ORIGINS: '*' })).toThrow(/CORS_ORIGINS/);
  });

  it('rejects non-https origins in production', () => {
    expect(() => loadEnv({ NODE_ENV: 'production', CORS_ORIGINS: 'http://x.test' })).toThrow(/CORS_ORIGINS/);
  });

  it('does not echo invalid values', () => {
    expect(() => loadEnv({ PORT: 'super-secret-value' })).toThrow(expect.not.stringContaining('super-secret-value'));
  });
});

describe('supabase env', () => {
  it('allows both empty', () => {
    const env = loadEnv({});
    expect(env.SUPABASE_URL).toBe('');
    expect(env.SUPABASE_PUBLISHABLE_KEY).toBe('');
  });

  it('rejects a url without a key', () => {
    expect(() => loadEnv({ SUPABASE_URL: 'https://example.supabase.co' })).toThrow(/SUPABASE_PUBLISHABLE_KEY/);
  });
});

describe('database TLS', () => {
  it('requires verified TLS in production', () => {
    expect(() => loadEnv({ NODE_ENV: 'production', CORS_ORIGINS: 'https://a.test' })).toThrow(/DATABASE_SSL/);
    expect(loadEnv({ NODE_ENV: 'production', CORS_ORIGINS: 'https://a.test', DATABASE_SSL: 'verify' }).DATABASE_SSL).toBe('verify');
  });

  it('reads the courses bucket from its S3 API URL, bucket included', () => {
    expect(loadEnv({ R2_COURSES_S3_URL: 'https://acct.r2.cloudflarestorage.com/courses' }).R2_COURSES_S3_URL).toEqual({ endpoint: 'https://acct.r2.cloudflarestorage.com', bucket: 'courses' });
    expect(loadEnv({}).R2_COURSES_S3_URL).toEqual({ endpoint: '', bucket: '' });
    for (const bad of ['http://acct.r2.cloudflarestorage.com/courses', 'https://acct.r2.cloudflarestorage.com', 'https://acct.r2.cloudflarestorage.com/a/b']) expect(() => loadEnv({ R2_COURSES_S3_URL: bad })).toThrow(/R2_COURSES_S3_URL/);
  });
});
