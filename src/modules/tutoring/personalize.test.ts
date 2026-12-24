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

describe('generic nicknames', () => {
  it('replaces يا شاطر (with or without tashkeel) and English epithets with the learner name, keeping cues aligned', () => {
    expect(personalize('أحسنت يا شاطر! هيا نكمل.', [], 'منى').text).toBe('أحسنت يا منى! هيا نكمل.');
    const text = 'أَحْسَنْتَ يَا شَاطِرُ، لاحظ هذا.';
    const out = personalize(text, [{ at: text.indexOf('لاحظ'), nodes: ['a'], edges: [] }], 'منى');
    expect(out.text).toBe('أَحْسَنْتَ يا منى، لاحظ هذا.');
    const at = out.cues[0]?.at ?? -1;
    expect(out.text.slice(at, at + 4)).toBe('لاحظ');
    expect(personalize('Great job, champ! Next, buddy.', [], 'Omar').text).toBe('Great job, Omar! Next, Omar.');
    expect(personalize('أحسنت يا بطل!', [], '').text).toBe('أحسنت!');
  });

  it('leaves real words alone', () => {
    expect(personalize('يا شاطئ البحر', [], 'منى').text).toBe('يا شاطئ البحر');
    expect(personalize('the champion pal-ette', [], 'Omar').text).toBe('the champion pal-ette');
  });
});

describe('firstName', () => {
  it('takes the first word and strips Markdown and placeholder characters', () => {
    expect(firstName('  **Sara** Ahmed ')).toBe('Sara');
    expect(firstName('{{name}}')).toBe('name');
    expect(firstName(undefined)).toBe('');
  });
});
