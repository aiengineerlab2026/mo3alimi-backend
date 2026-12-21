import { loadEnv } from '../config/env.js';
import { createDb, dbConfigFromEnv } from './client.js';
import { runMigrations } from './migrate.js';

const { db, pool } = createDb(dbConfigFromEnv(loadEnv()));
await runMigrations(db);
console.log('Migrations applied.');
await pool.end();
