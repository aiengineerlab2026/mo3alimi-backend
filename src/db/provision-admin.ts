import { eq } from 'drizzle-orm';
import { loadEnv } from '../config/env.js';
import { hashPassword } from '../modules/auth/password.js';
import { createDb, dbConfigFromEnv } from './client.js';
import { users } from './schema.js';

/**
 * Production admin provisioning (no public admin registration exists):
 *   ADMIN_USERNAME=... ADMIN_EMAIL=... ADMIN_INITIAL_PASSWORD=... npm run admin:provision
 * The password must be changed at first login. Pass it via a secret manager, never shell history.
 */
const env = loadEnv();
const username = process.env.ADMIN_USERNAME?.trim().toLowerCase();
const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
const password = process.env.ADMIN_INITIAL_PASSWORD ?? '';
if (!username || !email || password.length < 16) {
  console.error('ADMIN_USERNAME, ADMIN_EMAIL and ADMIN_INITIAL_PASSWORD (>= 16 chars) are required.');
  process.exit(1);
}
const { db, pool } = createDb(dbConfigFromEnv(env));
const [existing] = await db.select({ id: users.id }).from(users).where(eq(users.username, username)).limit(1);
if (existing) {
  console.error('User already exists.');
  process.exit(1);
}
await db.insert(users).values({ username, email, displayName: username, role: 'admin', passwordHash: await hashPassword(password), mustChangePassword: true });
console.log(`Provisioned admin "${username}" (password change required at first login).`);
await pool.end();
