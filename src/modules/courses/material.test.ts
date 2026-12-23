import { describe, expect, it } from 'vitest';
import { shownMaterial } from './courses.service.js';

const focus = { diagramId: 'd1', nodes: ['a'], edges: [], cues: [] };
const visual = { documentId: '00000000-0000-4000-8000-000000000000', unit: 1, kind: 'png' as const, caption: '' };

describe('shownMaterial', () => {
  it('keeps only the material the teacher picked, and both when automatic or when the pick is missing', () => {
    const both = { diagramFocus: focus, visuals: [visual] };
    expect(shownMaterial({ ...both, material: 'diagram' })).toMatchObject({ diagramFocus: focus, visuals: [] });
    expect(shownMaterial({ ...both, material: 'visual' })).toMatchObject({ diagramFocus: null, visuals: [visual] });
    expect(shownMaterial({ ...both, material: null })).toMatchObject(both);
    expect(shownMaterial({ diagramFocus: null, visuals: [visual], material: 'diagram' })).toMatchObject({ visuals: [visual] });
  });
});
