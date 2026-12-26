import { z } from 'zod';

export const promptId = z.enum(['lesson-storyline', 'lesson-system', 'lesson-user', 'lesson-grounding-none', 'lesson-grounding-refs', 'lesson-review', 'tutor-system', 'lesson-diagram-regenerate', 'lesson-flow-assist', 'lesson-story-assist']);
export type PromptId = z.infer<typeof promptId>;
export const promptKind = z.enum(['system', 'user']);
export const promptItemView = z.object({
  id: promptId,
  kind: promptKind,
  body: z.string().min(1).max(20_000),
});
export const promptListView = z.object({ items: z.array(promptItemView).max(20) });
