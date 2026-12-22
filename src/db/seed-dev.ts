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
const passwordHash = await hashPassword('admin');
await db
  .insert(users)
  .values({ username: 'admin', displayName: 'Admin', role: 'admin', passwordHash, devSeed: true })
  .onConflictDoUpdate({
    target: users.username,
    set: { displayName: 'Admin', role: 'admin', passwordHash, disabled: false, mustChangePassword: false, devSeed: true },
  });
console.log('Migrated. Dev admin: admin / admin (development only).');
await pool.end();
