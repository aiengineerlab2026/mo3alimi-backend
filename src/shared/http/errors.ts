import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod';

/** Expected, client-safe errors. `message` is returned to the caller, so never put internals in it. */
export class AppError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

interface ErrorBody {
  error: { code: string; message: string; requestId: string; details?: unknown };
}

const body = (req: FastifyRequest, code: string, message: string, details?: unknown): ErrorBody => ({
  error: { code, message, requestId: req.id, ...(details === undefined ? {} : { details }) },
});

/** Narrows a value that must exist (e.g. a row returned by INSERT ... RETURNING). */
export function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error('Expected value to be present');
  return value;
}

export function errorHandler(err: FastifyError, req: FastifyRequest, reply: FastifyReply) {
  if (hasZodFastifySchemaValidationErrors(err)) {
    // Paths and messages only; never echo submitted values back.
    const details = err.validation.map((v) => ({ path: v.instancePath, message: v.message }));
    return reply.code(400).send(body(req, 'VALIDATION_ERROR', 'Request validation failed', details));
  }
  if (err instanceof AppError) {
    return reply.code(err.statusCode).send(body(req, err.code, err.message));
  }
  const status = err.statusCode ?? 500;
  if (status >= 400 && status < 500) {
    // Framework/plugin client errors (413 body too large, 415, 429 rate limit, malformed JSON).
    return reply.code(status).send(body(req, err.code || 'BAD_REQUEST', err.message));
  }
  req.log.error({ err }, 'unhandled error');
  return reply.code(500).send(body(req, 'INTERNAL_ERROR', 'Internal server error'));
}

export function notFoundHandler(req: FastifyRequest, reply: FastifyReply) {
  return reply.code(404).send(body(req, 'NOT_FOUND', 'Resource not found'));
}
