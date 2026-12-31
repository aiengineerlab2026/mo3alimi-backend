import { describe, expect, it } from 'vitest';
import { lessonPlanSchema, stripGeometricShapes, updatePartBody } from './courses.schemas.js';

const base = {
  title: 'Inertia',
  summary: 'Things keep moving.',
  objectives: ['Define inertia'],
  durationMinutes: 25,
  parts: [
    { type: 'introduction', title: 'Start', content: 'Hello {{name}}', narration: 'Hello there, {{name}}' },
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

describe('lessonPlanSchema', () => {
  it('accepts omitted nulls, string durations and uppercase option ids', () => {
    const parsed = lessonPlanSchema.safeParse({ ...base, durationMinutes: '25.4' });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.durationMinutes).toBe(25);
    expect(parsed.data.parts[1]).toMatchObject({ correctOptionId: 'b', options: [{ id: 'a' }, { id: 'b' }], question: 'A ball…' });
    expect(parsed.data.parts[0]).toMatchObject({ question: null, options: null, citations: [] });
  });

  it('strips decorative geometric shapes from part content instead of keeping them', () => {
    const parsed = lessonPlanSchema.safeParse({
      ...base,
      parts: [
        { ...base.parts[0], content: 'Hello {{name}} ▼ world\n■ item' },
        base.parts[1],
        base.parts[2],
      ],
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.parts[0]?.content).toBe('Hello {{name}} world\nitem');
    expect(parsed.data.parts[0]?.content).not.toMatch(/[▼■▶◆●]/);
  });

  it('strips geometric shapes from a teacher part edit', () => {
    const parsed = updatePartBody.safeParse({ content: 'Force ▶ mass' });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.content).toBe('Force mass');
  });
});

describe('stripGeometricShapes', () => {
  it('removes triangles and boxes and leaves letters and Markdown lists', () => {
    expect(stripGeometricShapes('▼ Start here')).toBe('Start here');
    expect(stripGeometricShapes('- keep lists\n▶ next')).toBe('- keep lists\nnext');
    expect(stripGeometricShapes('a × b = c')).toBe('a × b = c');
    expect(stripGeometricShapes('🔻 down')).toBe('down');
  });
});

describe('lessonPlanSchema answers', () => {
  it('still rejects a multiple-choice without a matching answer id', () => {
    const parsed = lessonPlanSchema.safeParse({
      ...base,
      parts: [base.parts[0], { ...base.parts[1], correctOptionId: 'z' }, base.parts[2]],
    });
    expect(parsed.success).toBe(false);
  });
});
