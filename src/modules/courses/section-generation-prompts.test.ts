import { describe, expect, it } from 'vitest';
import {
  SECTION_GENERATION_SYSTEM_PROMPT,
  sectionGenerationPrompts,
  sectionGenerationUserContent,
} from './section-generation-prompts.js';

describe('section generation prompt catalog', () => {
  it('lists the templates used when creating a section, without live lesson text', () => {
    expect(sectionGenerationPrompts.map((p) => p.id)).toEqual([
      'section-system',
      'section-user',
      'section-grounding-none',
      'section-grounding-refs',
    ]);
    expect(sectionGenerationPrompts[0]?.body).toBe(SECTION_GENERATION_SYSTEM_PROMPT);
    expect(SECTION_GENERATION_SYSTEM_PROMPT).toContain('instructional designer');
    expect(SECTION_GENERATION_SYSTEM_PROMPT).toContain('<teacher_request>');
    expect(SECTION_GENERATION_SYSTEM_PROMPT).toContain('tashkeel');
    expect(sectionGenerationPrompts.find((p) => p.id === 'section-user')?.body).toContain('{teacherRequest}');
    expect(sectionGenerationPrompts.find((p) => p.id === 'section-grounding-refs')?.body).toContain('{excerptText}');
    for (const p of sectionGenerationPrompts) {
      expect(p.body).not.toMatch(/@example\.|password|Bearer /i);
    }
  });

  it('fills the user message from course fields at generation time', () => {
    const body = sectionGenerationUserContent({
      language: 'ar',
      courseTitle: 'Physics',
      courseDescription: 'Mechanics',
      sectionTitle: 'Inertia',
      audience: '<audience_profile>\ntarget_audience: grade 10\n</audience_profile>',
      teacherRequest: 'Teach Newton 1',
      groundingPrompt: '<source_mode>general_knowledge (no reference documents attached)</source_mode>',
    });
    expect(body).toContain('<course language="ar">');
    expect(body).toContain('title: Physics');
    expect(body).toContain('<teacher_request>\nTeach Newton 1\n</teacher_request>');
    expect(body).toContain('general_knowledge');
  });
});
