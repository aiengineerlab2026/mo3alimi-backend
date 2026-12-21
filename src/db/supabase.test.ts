import { describe, expect, it } from 'vitest';
import { createSupabase } from './supabase.js';

describe('createSupabase', () => {
  it('is off when env is empty', () => {
    expect(createSupabase({ SUPABASE_URL: '', SUPABASE_PUBLISHABLE_KEY: '' })).toBeNull();
  });

  it.skipIf(Number(process.versions.node.split('.')[0]) < 22)('builds a client when url and publishable key are set', () => {
    const client = createSupabase({
      SUPABASE_URL: 'https://example.supabase.co',
      SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
    });
    expect(client).toBeTruthy();
  });
});
