import { describe, expect, it } from 'vitest';
import { checkLessonAgainstPlan } from './lesson-plan-check.js';

const plan = [
  { id: 'c1', name: 'Motion', buildsOn: [] },
  { id: 'c2', name: 'Inertia', buildsOn: ['c1'] },
  { id: 'c3', name: 'Friction', buildsOn: ['c2'] },
];
const teach = (concept: string | null, content = `teaching ${concept ?? 'intro'} with its own words`) => ({ type: 'concept', concept, content });
const ask = (concept: string | null, type = 'multiple_choice') => ({ type, concept, content: 'Check' });
const problems = (parts: Parameters<typeof checkLessonAgainstPlan>[1]) => checkLessonAgainstPlan(plan, parts).map((i) => `${i.part}: ${i.problem}`);

describe('checkLessonAgainstPlan', () => {
  it('accepts a lesson that teaches each concept in order before testing it', () => {
    expect(problems([teach(null), teach('c1'), teach('c2'), teach('c2'), ask('c2'), teach('c3'), ask('c3', 'open_question')])).toEqual([]);
  });

  it('flags premature and untagged questions, missing prerequisites, repeats, gaps and stacked pauses', () => {
    const long = 'the bus brakes suddenly and every standing rider keeps moving forward because bodies resist changes in motion until a force acts';
    expect(
      problems([
        ask('c1'), // before c1 is taught
        teach('c2'), // before its prerequisite c1
        teach('c1', long),
        ask(null),
        teach('c2'), // back to c2 after c1
        { type: 'interactive_question', concept: null, content: 'Ask' },
        { type: 'interactive_question', concept: null, content: 'Ask' },
        teach(null, `${long} again`),
      ]),
    ).toEqual([
      '1: This question tests "Motion" before any part has taught it.',
      '2: "Inertia" builds on "Motion", which has not been taught yet.',
      '4: A scored question is not tied to the concept it tests.',
      '5: Returns to "Inertia", already taught in part 2.',
      '7: Two question pauses in a row.',
      '8: Plan concept "Friction" is never taught.',
      '8: Repeats most of part 3.',
    ]);
  });

  it('without a plan, still checks repeats and pauses but no concept ids', () => {
    expect(checkLessonAgainstPlan([], [teach('x'), ask('x')])).toEqual([]);
  });
});
