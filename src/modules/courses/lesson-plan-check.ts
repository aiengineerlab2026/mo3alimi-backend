import { QUESTION_TYPES } from './courses.schemas.js';

/** One concept of the lesson's learning plan, ordered fundamentals → advanced. */
export type PlanConcept = { id: string; name: string; buildsOn: string[] };
type CheckPart = { type: string; concept?: string | null; content: string };
export type PlanIssue = { part: number; kind: 'structure'; problem: string; fix: string };

const SIMILAR = 0.6;
const words = (s: string) => new Set(s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3));
function similarity(a: Set<string>, b: Set<string>) {
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return shared / (a.size + b.size - shared || 1);
}

/**
 * Deterministic check of a generated lesson against its learning plan, beside the model review: questions before the
 * idea is taught, concepts taught before their prerequisites, concepts taught twice or never, near-duplicate parts and
 * stacked question pauses. Language-agnostic; issues feed the one revision pass.
 */
export function checkLessonAgainstPlan(concepts: readonly PlanConcept[], parts: readonly CheckPart[]): PlanIssue[] {
  const issues: PlanIssue[] = [];
  const add = (i: number, problem: string, fix: string) => issues.push({ part: i + 1, kind: 'structure', problem, fix });
  const known = new Map(concepts.map((c) => [c.id, c]));
  const name = (id: string) => known.get(id)?.name ?? id;
  const isQuestion = (p: CheckPart) => QUESTION_TYPES.has(p.type);
  // First part that explains each concept (question parts test, they do not teach).
  const taughtAt = new Map<string, number>();
  parts.forEach((p, i) => {
    if (p.concept && !isQuestion(p) && !taughtAt.has(p.concept)) taughtAt.set(p.concept, i);
  });

  let lastTaught: string | null = null;
  parts.forEach((p, i) => {
    if (isQuestion(p)) {
      if (p.type === 'interactive_question') {
        if (parts[i - 1]?.type === 'interactive_question') add(i, 'Two question pauses in a row.', 'Teach something between them, or merge them into one pause.');
        return;
      }
      if (!concepts.length) return; // no plan (teacher's own story): only the plan-free checks below
      if (!p.concept) return void add(i, 'A scored question is not tied to the concept it tests.', 'Set "concept" to the plan concept the previous parts just taught, and ask about that concept only.');
      const at = taughtAt.get(p.concept);
      if (at === undefined || at > i) add(i, `This question tests "${name(p.concept)}" before any part has taught it.`, 'Move the question after the part that explains this concept, or teach the concept first.');
      return;
    }
    if (!p.concept || !concepts.length) return;
    const c = known.get(p.concept);
    if (concepts.length && !c) add(i, `Unknown concept id "${p.concept}".`, 'Use one of the <storyline> concept ids, or null for an introduction or summary.');
    for (const b of c?.buildsOn ?? []) {
      const at = taughtAt.get(b);
      if (known.has(b) && (at === undefined || at > i)) add(i, `"${name(p.concept)}" builds on "${name(b)}", which has not been taught yet.`, `Teach "${name(b)}" in an earlier part first.`);
    }
    // Returning to a concept after moving on repeats it; consecutive parts deepening one concept are fine.
    const first = taughtAt.get(p.concept);
    if (first !== undefined && first < i && lastTaught !== p.concept) add(i, `Returns to "${name(p.concept)}", already taught in part ${first + 1}.`, 'Merge it into that part, or build on it here with a new step instead of re-explaining it.');
    lastTaught = p.concept;
  });

  for (const c of concepts) if (!taughtAt.has(c.id)) add(Math.max(0, parts.length - 1), `Plan concept "${c.name}" is never taught.`, 'Teach it in its place in the sequence, or drop it from the lesson if it is not needed.');

  // Near-duplicate teaching text, whatever the tags say.
  const sets = parts.map((p) => (isQuestion(p) ? null : words(p.content)));
  for (let i = 0; i < parts.length; i++) {
    for (let j = 0; j < i; j++) {
      const a = sets[i];
      const b = sets[j];
      if (a && b && a.size >= 15 && b.size >= 15 && similarity(a, b) >= SIMILAR) {
        add(i, `Repeats most of part ${j + 1}.`, 'Cut what was already said and take the next step instead.');
        break;
      }
    }
  }
  return issues;
}
