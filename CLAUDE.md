# Backend (Fastify 5 + Zod, modular monolith)

Rules: `.claude/rules/backend-architecture.md`, `backend-security.md`, `ai-security.md`.

## Layout
```
src/
  app.ts                 composition root: plugins, security, error handling, module registration
  server.ts              process entry (listen, graceful shutdown)
  config/env.ts          the only place that reads process.env (zod-validated)
  shared/http/           errors (AppError, error/404 handlers), access (route access gate)
  modules/<feature>/     <feature>.routes.ts → .service.ts → .repository.ts, .schemas.ts, tests
test/                    integration tests (app.inject), incl. security/authz regression
```

Every route **must** declare `config: { access: 'public' | { roles: [...] } }` (startup fails otherwise) and Zod schemas for params/query/body **and response**. Protected routes currently fail closed (401) until the auth module exists.

## Commands
`npm run dev` · `npm run lint` · `npm run typecheck` · `npm run test:unit` · `npm run test:integration` · `npm run build` · OpenAPI at `GET /openapi.json` (non-production)
