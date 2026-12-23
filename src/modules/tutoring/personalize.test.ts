import { describe, expect, it } from 'vitest';
import { firstName, personalize } from './tutoring.service.js';

describe('personalize', () => {
  it('fills in the name and shifts later cues by the length difference', () => {
    const text = 'Hi {{name}}! Look at this. And {{name}}, that.';
    const out = personalize(text, [{ at: 0, nodes: ['a'], edges: [] }, { at: text.indexOf('Look'), nodes: ['b'], edges: [] }, { at: text.indexOf('that'), nodes: ['c'], edges: [] }], 'Mona');
    expect(out.text).toBe('Hi Mona! Look at this. And Mona, that.');
    expect(out.cues.map((c) => out.text.slice(c.at, c.at + 4))).toEqual(['Hi M', 'Look', 'that']);
  });

  it('drops the placeholder cleanly when there is no name', () => {
    expect(personalize('Great work, {{name}}!', [], '').text).toBe('Great work!');
    expect(personalize('أحسنت يا {{name}}!', [], '').text).toBe('أحسنت!');
  });
});

describe('firstName', () => {
  it('takes the first word and strips Markdown and placeholder characters', () => {
    expect(firstName('  **Sara** Ahmed ')).toBe('Sara');
    expect(firstName('{{name}}')).toBe('name');
    expect(firstName(undefined)).toBe('');
  });
});
