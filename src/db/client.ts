import { readFileSync } from 'node:fs';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema.js';

export interface DbConfig {
  url: string;
  ssl?: 'disable' | 'verify' | 'no-verify';
  caCertPath?: string;
}

function sslOptions(cfg: DbConfig): pg.PoolConfig['ssl'] {
  if (!cfg.ssl || cfg.ssl === 'disable') return false;
  if (cfg.ssl === 'no-verify') return { rejectUnauthorized: false };
  return { rejectUnauthorized: true, ...(cfg.caCertPath ? { ca: readFileSync(cfg.caCertPath, 'utf8') } : {}) };
}

export function createDb(cfg: DbConfig | string) {
  const c = typeof cfg === 'string' ? { url: cfg } : cfg;
  // statement_timeout is a startup parameter the transaction pooler (6543) ignores; query_timeout is enforced by the
  // client, so the 15 s cap holds in either pooler mode.
  // ponytail: 6 + pg-boss's 3 stays under Supabase's session-pooler cap (15 clients) with room for a restart;
  // raise both with the pooler's pool_size, or move this pool to the transaction pooler (6543) when scaling.
  const pool = new pg.Pool({ connectionString: c.url, ssl: sslOptions(c), max: 6, idleTimeoutMillis: 10_000, statement_timeout: 15_000, query_timeout: 15_000 });
  // An idle client dropped by the server (pooler restart, network blip) is emitted here; unhandled, it would crash
  // the process. The pool already discards that client and opens a fresh one on the next query.
  pool.on('error', () => {}); // ponytail: silent; log it once the db module has a logger
  return { db: drizzle(pool, { schema }), pool };
}

export const dbConfigFromEnv = (env: { DATABASE_URL: string; DATABASE_SSL: DbConfig['ssl']; DATABASE_CA_CERT: string }): DbConfig => ({
  url: env.DATABASE_URL,
  ssl: env.DATABASE_SSL,
  ...(env.DATABASE_CA_CERT ? { caCertPath: env.DATABASE_CA_CERT } : {}),
});

export type Db = ReturnType<typeof createDb>['db'];
