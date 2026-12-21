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
  const pool = new pg.Pool({ connectionString: c.url, ssl: sslOptions(c), max: 10, statement_timeout: 15_000 });
  return { db: drizzle(pool, { schema }), pool };
}

export const dbConfigFromEnv = (env: { DATABASE_URL: string; DATABASE_SSL: DbConfig['ssl']; DATABASE_CA_CERT: string }): DbConfig => ({
  url: env.DATABASE_URL,
  ssl: env.DATABASE_SSL,
  ...(env.DATABASE_CA_CERT ? { caCertPath: env.DATABASE_CA_CERT } : {}),
});

export type Db = ReturnType<typeof createDb>['db'];
