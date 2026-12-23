import { z } from 'zod';

export const promptId = z.enum(['section-storyline', 'section-system', 'section-user', 'section-grounding-none', 'section-grounding-refs', 'section-review', 'tutor-system', 'section-diagram-regenerate', 'section-flow-assist', 'section-story-assist']);
export type PromptId = z.infer<typeof promptId>;
export const promptKind = z.enum(['system', 'user']);
export const promptItemView = z.object({
  id: promptId,
  kind: promptKind,
  body: z.string().min(1).max(20_000),
});
export const promptListView = z.object({ items: z.array(promptItemView).max(20) });
