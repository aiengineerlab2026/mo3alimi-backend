import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { promptHides } from '../../db/schema.js';
import { audit } from '../../shared/audit.js';
import { AppError } from '../../shared/http/errors.js';
import { sectionGenerationPrompts } from '../courses/section-generation-prompts.js';
import type { PromptId } from './prompts.schemas.js';

type Actor = { id: string };

const notFound = () => new AppError(404, 'NOT_FOUND', 'Resource not found');
const known = new Set(sectionGenerationPrompts.map((p) => p.id));

export function createPromptsService(db: Db) {
  return {
    async list(actor: Actor) {
      const hidden = await db.select({ promptId: promptHides.promptId }).from(promptHides).where(eq(promptHides.userId, actor.id));
      const skip = new Set(hidden.map((h) => h.promptId));
      return { items: sectionGenerationPrompts.filter((p) => !skip.has(p.id)) };
    },

    /** Removes the prompt from this caller's catalog only. Unknown or already-removed ⇒ 404. */
    async remove(actor: Actor, id: PromptId) {
      if (!known.has(id)) throw notFound();
      const [row] = await db
        .insert(promptHides)
        .values({ userId: actor.id, promptId: id })
        .onConflictDoNothing()
        .returning({ promptId: promptHides.promptId });
      if (!row) throw notFound();
      await audit(db, { actorId: actor.id, action: 'prompts.deleted', targetType: 'prompt', targetId: id });
    },
  };
}

export type PromptsService = ReturnType<typeof createPromptsService>;
