import { afterEach, describe, expect, it, vi } from 'vitest';
import { r2Store } from './r2.js';

const KEY = /^[0-9a-f-]{36}\/logo\/[0-9a-f]{64}\.png$/;
const key = `00000000-0000-0000-0000-000000000000/logo/${'a'.repeat(64)}.png`;

describe('r2Store.url (signed direct links)', () => {
  afterEach(() => vi.useRealTimers());

  it('signs a GET link valid 2 h from the start of the hour, stable within the hour', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-01T10:05:00Z'));
    const s = r2Store('https://acct.r2.cloudflarestorage.com', 'courses', 'AKID', 'SECRET', 1000, KEY);
    const u = new URL(s.url?.(key) ?? '');
    expect(u.origin + u.pathname).toBe(`https://acct.r2.cloudflarestorage.com/courses/${key}`);
    expect(u.searchParams.get('X-Amz-Date')).toBe('20270101T100000Z');
    expect(u.searchParams.get('X-Amz-Expires')).toBe('7200');
    expect(u.searchParams.get('X-Amz-Credential')).toBe('AKID/20270101/auto/s3/aws4_request');
    expect(u.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
    expect(u.toString()).not.toContain('SECRET');
    vi.setSystemTime(new Date('2027-01-01T10:55:00Z'));
    expect(s.url?.(key)).toBe(u.toString());
  });

  it('refuses unsafe keys and missing credentials', () => {
    expect(r2Store('https://acct.r2.cloudflarestorage.com', 'courses', 'AKID', 'SECRET', 1000, KEY).url?.('../secret.png')).toBeNull();
    expect(r2Store('', 'courses', '', '', 1000, KEY).url?.(key)).toBeNull();
  });
});
