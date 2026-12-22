import { describe, expect, it } from 'vitest';
import { sectionPlanSchema } from './courses.schemas.js';

const base = {
  title: 'Inertia',
  summary: 'Things keep moving.',
  objectives: ['Define inertia'],
  durationMinutes: 25,
  parts: [
    { type: 'introduction', title: 'Start', content: 'Hello', narration: 'Hello there' },
    {
      type: 'multiple_choice',
      title: 'Check',
      content: 'Pick one',
      narration: 'Which is true?',
      question: 'A ball…',
      options: [
        { id: 'A', text: 'stops' },
        { id: 'B', text: 'keeps moving' },
      ],
      correctOptionId: 'B',
      interactionRequired: true,
    },
    { type: 'summary', title: 'Recap', content: 'Inertia.', narration: 'To recap' },
  ],
};

describe('sectionPlanSchema', () => {
  it('accepts omitted nulls, string durations and uppercase option ids', () => {
    const parsed = sectionPlanSchema.safeParse({ ...base, durationMinutes: '25.4' });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.durationMinutes).toBe(25);
    expect(parsed.data.parts[1]).toMatchObject({ correctOptionId: 'b', options: [{ id: 'a' }, { id: 'b' }], question: 'A ball…' });
    expect(parsed.data.parts[0]).toMatchObject({ question: null, options: null, citations: [] });
  });

  it('still rejects a multiple-choice without a matching answer id', () => {
    const parsed = sectionPlanSchema.safeParse({
      ...base,
      parts: [base.parts[0], { ...base.parts[1], correctOptionId: 'z' }, base.parts[2]],
    });
    expect(parsed.success).toBe(false);
  });
});
