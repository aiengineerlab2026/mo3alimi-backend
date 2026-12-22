import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { formatZodIssues, parseJsonPayload } from './structured-output.js';

describe('parseJsonPayload', () => {
  it('reads fenced JSON and surrounding prose', () => {
    expect(parseJsonPayload('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(parseJsonPayload('Here you go:\n{"a":1}\nThanks')).toEqual({ a: 1 });
  });
});

describe('formatZodIssues', () => {
  it('lists path and message without echoing the invalid value', () => {
    const parsed = z.object({ secret: z.string().max(3) }).safeParse({ secret: 'hunter2-value' });
    if (parsed.success) throw new Error('expected failure');
    const text = formatZodIssues(parsed.error);
    expect(text).toContain('secret:');
    expect(text).not.toContain('hunter2-value');
  });
});
