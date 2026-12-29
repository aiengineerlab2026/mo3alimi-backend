import { describe, expect, it } from 'vitest';
import { lessonAssistantOutput, resolveAssistant, type AssistantContext } from './lesson-assistant.js';

const ctx: AssistantContext = {
  course: { title: 'Physics', language: 'en' },
  lesson: { title: 'Inertia', description: 'Old', selected: 1 },
  diagrams: [{ id: 'g1', title: 'Forces', nodes: [{ id: 'a', label: 'Push' }, { id: 'b', label: 'Motion' }, { id: 'c', label: 'Friction' }], edges: [{ id: 'e1', from: 'a', to: 'b' }, { id: 'e2', from: 'b', to: 'c' }] }],
  lessons: [{ id: 'l1', title: 'Inertia', current: true, parts: [{ type: 'concept', title: 'Intro', content: 'x', question: null }, { type: 'concept', title: 'Push', content: 'y', question: null }] }],
  material: [],
  exams: [],
};
const say = { ask: 'ASK', published: 'PUB' };
const run = (o: Record<string, unknown>) => resolveAssistant(lessonAssistantOutput.parse({ reply: 'ok', ...o }), ctx, say);

describe('lesson assistant edits', () => {
  it('edits the lesson title and description', () => {
    expect(run({ kind: 'edit_lesson', title: 'Newton’s first law', description: 'New' }).lesson).toEqual({ title: 'Newton’s first law', description: 'New' });
    expect(run({ kind: 'edit_lesson' }).kind).toBe('ask');
  });

  it('edits only the changed fields of the named part, else the selected one', () => {
    expect(run({ kind: 'edit_part', part: 'P1', title: 'Hello' }).edit).toEqual({ index: 0, changes: { title: 'Hello' } });
    expect(run({ kind: 'edit_part', content: 'Shorter' }).edit).toEqual({ index: 1, changes: { content: 'Shorter' } });
  });

  it('turns diagram and node tags into ids, dropping tags that do not resolve', () => {
    const r = run({ kind: 'edit_part', part: 'P2', diagram: 'D1', nodes: ['D1.N1', 'D1.N2', 'D1.N9', 'D2.N1'], show: 'diagram' });
    expect(r.edit?.changes).toEqual({ diagramFocus: { diagramId: 'g1', nodes: ['a', 'b'], edges: ['e1'], cues: [] }, material: 'diagram' });
    expect(run({ kind: 'edit_part', part: 'P2', diagram: 'none' }).edit?.changes).toEqual({ diagramFocus: null });
  });

  it('asks instead of guessing a part or diagram that is not there', () => {
    expect(run({ kind: 'edit_part', part: 'P9', title: 'x y' }).kind).toBe('ask');
    expect(run({ kind: 'edit_part', part: 'P1', diagram: 'D3' }).kind).toBe('ask');
    expect(run({ kind: 'edit_part', part: 'P1' }).kind).toBe('ask');
  });
});
