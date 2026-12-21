import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { Db } from './client.js';

export const migrationsFolder = new URL('../../db/migrations', import.meta.url).pathname;

export async function runMigrations(db: Db) {
  await migrate(db, { migrationsFolder });
}
