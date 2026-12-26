/** A learner's real progress in one course. For staff, `tag` is the learner's tag ("S1") and `learner` their name. */
export interface ProgressFact {
  course: string;
  percent: number;
  done: number;
  total: number;
  tag?: string;
  learner?: string;
}

/**
 * Whole-course progress, the same figure as the course page's bar (each lesson with parts weighs the same), plus parts
 * done of all parts. No session = not started; a session on a lesson without parts counts as 0.
 */
export function courseProgress(lessons: { id: string; parts: number }[], s: { lessonId: string; partIndex: number; status: string } | null | undefined) {
  const learnable = lessons.filter((x) => x.parts > 0);
  const total = learnable.reduce((n, x) => n + x.parts, 0);
  if (!s) return { percent: 0, done: 0, total };
  if (s.status === 'finished') return { percent: 100, done: total, total };
  const li = learnable.findIndex((x) => x.id === s.lessonId);
  if (li < 0) return { percent: 0, done: 0, total };
  const here = learnable[li]?.parts ?? 1;
  const done = learnable.slice(0, li).reduce((n, x) => n + x.parts, 0) + Math.min(s.partIndex, here);
  return { percent: Math.round(((li + Math.min(1, s.partIndex / here)) / learnable.length) * 100), done, total };
}

const OPEN = '```progress';
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();

function fixBlock(body: string, facts: ProgressFact[]): string {
  let named = '';
  let tag = '';
  try {
    const v = JSON.parse(body) as { course?: unknown; learner?: unknown };
    if (typeof v.course === 'string') named = norm(v.course);
    if (typeof v.learner === 'string') tag = /S\d{1,4}/i.exec(v.learner)?.[0].toUpperCase() ?? '';
  } catch {
    // unreadable: matched by the only candidate below, if there is just one
  }
  // Staff charts name a learner by tag; a block that names none may only match a learner-less (own) fact.
  const pool = facts.filter((f) => (tag ? f.tag === tag : !f.tag));
  const fact = pool.find((f) => norm(f.course) === named) ?? pool.find((f) => named && (norm(f.course).includes(named) || named.includes(norm(f.course)))) ?? (pool.length === 1 ? pool[0] : undefined);
  if (!fact) return '';
  const { course, percent, done, total, learner } = fact;
  return `${OPEN}\n${JSON.stringify(learner ? { learner, course, percent, done, total } : { course, percent, done, total })}\n\`\`\``;
}

/**
 * Rewrites the tutor's ```progress chart blocks while streaming: the course is matched to the learner's own courses
 * and the numbers always come from the server (whole-course progress), never from the model. Unknown courses are dropped.
 */
export function progressFixer(facts: ProgressFact[]) {
  let held = '';
  const run = (final: boolean) => {
    let out = '';
    let rest = held;
    for (;;) {
      const at = rest.indexOf(OPEN);
      if (at < 0) {
        // Hold back a tail that may be the start of a block cut between chunks.
        let keep = 0;
        if (!final) for (let n = Math.min(OPEN.length - 1, rest.length); n > 0; n--) if (OPEN.startsWith(rest.slice(-n))) { keep = n; break; }
        out += rest.slice(0, rest.length - keep);
        held = rest.slice(rest.length - keep);
        return out;
      }
      out += rest.slice(0, at);
      const close = rest.indexOf('```', at + OPEN.length);
      if (close < 0) {
        held = final ? '' : rest.slice(at); // an unfinished block at the end is dropped
        return out;
      }
      out += fixBlock(rest.slice(at + OPEN.length, close).trim(), facts);
      rest = rest.slice(close + 3);
    }
  };
  return {
    push(chunk: string) {
      held += chunk;
      return run(false);
    },
    flush() {
      return run(true);
    },
  };
}
