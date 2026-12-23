import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { afterEach, describe, expect, it } from 'vitest';
import { localStore, supabaseStore } from './storage.js';

const key = '11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222';
let dir = '';
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe('localStore', () => {
  it('appends at the right offset, reads ranges and removes', async () => {
    dir = await mkdtemp(join(tmpdir(), 'media-'));
    const s = localStore(dir);
    const h = await s.begin(key, 10, 'application/octet-stream');
    await s.append(h, key, 0, Buffer.from('hello'));
    await expect(s.append(h, key, 0, Buffer.from('again'))).rejects.toThrow('offset');
    await s.append(h, key, 5, Buffer.from('world'));
    await s.complete(h, key);
    const r = await s.read(key, { start: 3, end: 6 });
    expect(await text(r.body)).toBe('lowo');
    expect(r).toMatchObject({ size: 10, start: 3, end: 6 });
    await s.remove(key);
    await expect(s.read(key)).rejects.toThrow();
  });

  it('only accepts generated keys (no path traversal)', async () => {
    dir = await mkdtemp(join(tmpdir(), 'media-'));
    const s = localStore(dir);
    for (const bad of ['../etc/passwd', `${key}/../../x`, 'a/b']) await expect(s.begin(bad, 1, 'x')).rejects.toThrow();
  });
});

it('supabaseStore reports missing credentials until the secret key is set', () => {
  expect(supabaseStore('https://x.supabase.co', '', 'part-videos').status).toBe('missing_credentials');
});
