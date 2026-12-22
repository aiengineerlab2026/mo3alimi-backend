import type { z } from 'zod';

const PREVIOUS_OUTPUT_CHARS = 24_000;

/** Pull a JSON value out of model text (fences, leading prose). Never eval. */
export function parseJsonPayload(text: string): unknown {
  const trimmed = text.trim().replace(/^\uFEFF/, '');
  const fenced = /^```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const body = (fenced?.[1] ?? trimmed).trim();
  try {
    return JSON.parse(body);
  } catch {
    const start = body.indexOf('{');
    const end = body.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(body.slice(start, end + 1));
    throw new SyntaxError('not json');
  }
}

/** Path + message only — no issue input (can be large or untrusted). */
export function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 24)
    .map((i) => `${i.path.length ? i.path.join('.') : '(root)'}: ${i.message}`)
    .join('\n');
}

export function clipUntrusted(text: string, max = PREVIOUS_OUTPUT_CHARS): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n…`;
}
