import { describe, expect, it } from 'vitest';
import {
  SECTION_GENERATION_SYSTEM_PROMPT,
  sectionGenerationPrompts,
  sectionGenerationUserContent,
} from './section-generation-prompts.js';

describe('section generation prompt catalog', () => {
  it('lists the templates used when creating a section, without live lesson text', () => {
    expect(sectionGenerationPrompts.map((p) => p.id)).toEqual(['section-storyline', 'section-system', 'section-user', 'section-grounding-none', 'section-grounding-refs', 'section-review', 'tutor-system', 'section-diagram-regenerate']);
    expect(sectionGenerationPrompts.find((p) => p.id === 'section-system')?.body).toBe(SECTION_GENERATION_SYSTEM_PROMPT);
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

  it('asks for a storyline-driven tutor lesson without mandatory questions or static placeholders', () => {
    expect(SECTION_GENERATION_SYSTEM_PROMPT).toContain('<storyline>');
    expect(SECTION_GENERATION_SYSTEM_PROMPT).toContain('why an idea is needed before how');
    expect(SECTION_GENERATION_SYSTEM_PROMPT).toContain('no required number of questions');
    expect(SECTION_GENERATION_SYSTEM_PROMPT).toContain('usesAnswers');
    expect(SECTION_GENERATION_SYSTEM_PROMPT).toContain('Never write placeholders');
    expect(SECTION_GENERATION_SYSTEM_PROMPT).toContain('geometric shapes');
    expect(SECTION_GENERATION_SYSTEM_PROMPT).toContain('diagramFocus');
    expect(SECTION_GENERATION_SYSTEM_PROMPT).toContain('never invent values');
    expect(SECTION_GENERATION_SYSTEM_PROMPT).not.toMatch(/MUST reuse that answer|include 1–2 interactive_question/);
  });
});
