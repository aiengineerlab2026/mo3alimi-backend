import { loadEnv } from '../config/env.js';
import { hashPassword } from '../modules/auth/password.js';
import { createDb, dbConfigFromEnv } from './client.js';
import { runMigrations } from './migrate.js';
import { users } from './schema.js';

/**
 * Local development only: migrates and seeds admin/admin.
 * The account is flagged dev_seed, and login refuses dev_seed accounts unless NODE_ENV=development.
 */
const env = loadEnv();
if (env.NODE_ENV !== 'development') {
  console.error('Refusing to seed: NODE_ENV must be "development".');
  process.exit(1);
}
const { db, pool } = createDb(dbConfigFromEnv(env));
await runMigrations(db);
await db
  .insert(users)
  .values({ username: 'admin', displayName: 'Admin', role: 'admin', passwordHash: await hashPassword('admin'), devSeed: true })
  .onConflictDoNothing();
console.log('Migrated. Dev admin: admin / admin (development only).');
await pool.end();
