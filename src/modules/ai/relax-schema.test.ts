import { describe, expect, it } from 'vitest';
import { relaxSchema } from './ai.service.js';

describe('relaxSchema', () => {
  it('drops value bounds but keeps structure, enums and property names that look like bound keys', () => {
    const out = relaxSchema({
      $schema: 'x',
      type: 'object',
      required: ['maxLength'],
      properties: {
        maxLength: { type: 'string', minLength: 1, maxLength: 9 },
        list: { type: 'array', maxItems: 3, items: { type: 'integer', minimum: 0, enum: [1, 2] } },
      },
    });
    expect(out).toEqual({
      type: 'object',
      required: ['maxLength'],
      properties: {
        maxLength: { type: 'string' },
        list: { type: 'array', items: { type: 'integer', enum: [1, 2] } },
      },
    });
  });
});
