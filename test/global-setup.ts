import { createDb } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://mo3alimi:mo3alimi_dev_only@127.0.0.1:5433/mo3alimi_test';

export default async function setup() {
  const { db, pool } = createDb(TEST_DATABASE_URL);
  await runMigrations(db);
  await pool.end();
}
