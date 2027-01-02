import { and, eq, gt, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import type { Env } from '../../config/env.js';
import type { Db } from '../../db/client.js';
import { passwordResets, sessions, socketTickets, users } from '../../db/schema.js';
import { audit } from '../../shared/audit.js';
import { randomToken, sha256 } from '../../shared/crypto.js';
import { AppError } from '../../shared/http/errors.js';
import type { PublicUser } from './auth.schemas.js';
import { dummyVerify, hashPassword, verifyPassword } from './password.js';

type UserRow = typeof users.$inferSelect;
export type AuthUser = PublicUser & { sessionId: string };

const toPublic = (u: UserRow): PublicUser => ({
  id: u.id,
  username: u.username,
  displayName: u.displayName,
  role: u.role,
  locale: u.locale,
  mustChangePassword: u.mustChangePassword,
});

const invalidCredentials = () => new AppError(401, 'INVALID_CREDENTIALS', 'Invalid username or password');
const IDLE_MS = 48 * 3600_000;

export function createAuthService(db: Db, env: Env, log: { warn: (o: object, m: string) => void }) {
  async function createSession(user: UserRow, ip?: string) {
    const token = randomToken();
    const expiresAt = new Date(Date.now() + env.SESSION_TTL_HOURS * 3600_000);
    await db.insert(sessions).values({ tokenHash: sha256(token), userId: user.id, expiresAt, ip: ip ?? null });
    return { token, expiresAt: expiresAt.toISOString(), user: toPublic(user) };
  }

  async function sessionUser(which: SQL): Promise<AuthUser | null> {
    const now = new Date();
    const [row] = await db
      .select({ session: sessions, user: users })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .where(and(which, gt(sessions.expiresAt, now)))
      .limit(1);
    if (!row || row.user.disabled) return null;
    if (row.user.devSeed && env.NODE_ENV !== 'development') return null;
    if (now.getTime() - row.session.lastSeenAt.getTime() > IDLE_MS) {
      await db.delete(sessions).where(eq(sessions.id, row.session.id));
      return null;
    }
    if (now.getTime() - row.session.lastSeenAt.getTime() > 5 * 60_000) {
      await db.update(sessions).set({ lastSeenAt: now }).where(eq(sessions.id, row.session.id));
    }
    return { ...toPublic(row.user), sessionId: row.session.id };
  }

  return {
    async register(input: {
      role: 'teacher' | 'student' | 'organization';
      username: string;
      email: string;
      displayName: string;
      password: string;
      locale: string;
      grade?: string;
    }, ip?: string) {
      const passwordHash = await hashPassword(input.password);
      const [user] = await db
        .insert(users)
        .values({ role: input.role, username: input.username, email: input.email, displayName: input.displayName, locale: input.locale, grade: input.role === 'student' ? (input.grade ?? '') : '', passwordHash })
        .onConflictDoNothing()
        .returning();
      // Same message for username or email taken; don't reveal which.
      if (!user) throw new AppError(409, 'ACCOUNT_EXISTS', 'An account with these details already exists');
      await audit(db, { actorId: user.id, action: 'auth.register', targetType: 'user', targetId: user.id, metadata: { role: user.role }, ...(ip ? { ip } : {}) });
      return createSession(user, ip);
    },

    async login(identifier: string, password: string, ip?: string) {
      const [user] = await db
        .select()
        .from(users)
        .where(or(eq(users.username, identifier), eq(users.email, identifier)))
        .limit(1);
      if (!user) {
        await dummyVerify(password);
        throw invalidCredentials();
      }
      const ok = await verifyPassword(user.passwordHash, password);
      const devSeedBlocked = user.devSeed && env.NODE_ENV !== 'development';
      if (!ok || user.disabled || devSeedBlocked) {
        await audit(db, { actorId: user.id, action: 'auth.login_failed', targetType: 'user', targetId: user.id, metadata: { reason: !ok ? 'password' : user.disabled ? 'disabled' : 'dev_seed' }, ...(ip ? { ip } : {}) });
        throw invalidCredentials();
      }
      await db.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, user.id));
      await audit(db, { actorId: user.id, action: 'auth.login', targetType: 'user', targetId: user.id, ...(ip ? { ip } : {}) });
      return createSession(user, ip);
    },

    /** Resolves a bearer token to a user, enforcing expiry, idle timeout and disabled accounts. */
    authenticate: (token: string) => sessionUser(eq(sessions.tokenHash, sha256(token))),

    /** The session's user again (a long-lived socket re-checks before each message, so logout and expiry end it). */
    authenticateSession: (sessionId: string) => sessionUser(eq(sessions.id, sessionId)),

    /** A one-use ticket, valid for a minute, to open the chat socket as this session (the session token stays server-side). */
    async socketTicket(sessionId: string) {
      const ticket = randomToken();
      await db.delete(socketTickets).where(lt(socketTickets.expiresAt, new Date())); // ponytail: expired tickets swept on issue
      await db.insert(socketTickets).values({ tokenHash: sha256(ticket), sessionId, expiresAt: new Date(Date.now() + 60_000) });
      return ticket;
    },

    /** Spends a socket ticket: the same checks as a bearer token, and it can never be used twice. */
    async redeemSocketTicket(ticket: string): Promise<AuthUser | null> {
      const [t] = await db.delete(socketTickets).where(and(eq(socketTickets.tokenHash, sha256(ticket)), gt(socketTickets.expiresAt, new Date()))).returning({ sessionId: socketTickets.sessionId });
      return t ? sessionUser(eq(sessions.id, t.sessionId)) : null;
    },

    async logout(sessionId: string) {
      await db.delete(sessions).where(eq(sessions.id, sessionId));
    },

    async profile(user: AuthUser) {
      const [row] = await db.select({ username: users.username, displayName: users.displayName, email: users.email }).from(users).where(eq(users.id, user.id)).limit(1);
      if (!row) throw new AppError(404, 'NOT_FOUND', 'Not found');
      return row;
    },

    async updateProfile(user: AuthUser, input: { displayName: string; email: string; currentPassword?: string | undefined }) {
      const [row] = await db.select().from(users).where(eq(users.id, user.id)).limit(1);
      if (!row) throw new AppError(404, 'NOT_FOUND', 'Not found');
      const emailChanged = input.email !== row.email;
      if (emailChanged && !(input.currentPassword && (await verifyPassword(row.passwordHash, input.currentPassword)))) {
        throw new AppError(400, 'INVALID_PASSWORD', 'Current password is incorrect');
      }
      const [next] = await db
        .update(users)
        .set({ displayName: input.displayName, email: input.email })
        .where(eq(users.id, user.id))
        .returning({ username: users.username, displayName: users.displayName, email: users.email })
        .catch((e: unknown) => {
          // Unique email index; same generic message as registration.
          if ((e as { code?: string; cause?: { code?: string } }).code === '23505' || (e as { cause?: { code?: string } }).cause?.code === '23505') {
            throw new AppError(409, 'ACCOUNT_EXISTS', 'An account with these details already exists');
          }
          throw e;
        });
      if (!next) throw new AppError(404, 'NOT_FOUND', 'Not found');
      await audit(db, { actorId: user.id, action: 'auth.profile_updated', targetType: 'user', targetId: user.id, metadata: { nameChanged: input.displayName !== row.displayName, emailChanged } });
      return next;
    },

    async changePassword(user: AuthUser, current: string, next: string) {
      const [row] = await db.select().from(users).where(eq(users.id, user.id)).limit(1);
      if (!row || !(await verifyPassword(row.passwordHash, current))) {
        throw new AppError(400, 'INVALID_PASSWORD', 'Current password is incorrect');
      }
      if (current === next) throw new AppError(400, 'PASSWORD_REUSED', 'Choose a new password');
      await db
        .update(users)
        .set({ passwordHash: await hashPassword(next), mustChangePassword: false, devSeed: false })
        .where(eq(users.id, user.id));
      // Revoke every other session.
      await db.delete(sessions).where(and(eq(sessions.userId, user.id), sql`${sessions.id} <> ${user.sessionId}`));
      await audit(db, { actorId: user.id, action: 'auth.password_changed', targetType: 'user', targetId: user.id });
    },

    async requestPasswordReset(email: string) {
      const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1);
      if (!user || user.disabled) return; // uniform response; no enumeration
      const token = randomToken();
      await db.insert(passwordResets).values({
        userId: user.id,
        tokenHash: sha256(token),
        expiresAt: new Date(Date.now() + 30 * 60_000),
      });
      await audit(db, { actorId: user.id, action: 'auth.password_reset_requested', targetType: 'user', targetId: user.id });
      const link = `${env.APP_URL}/${user.locale}/reset-password#token=${token}`;
      if (env.NODE_ENV === 'development') {
        // ponytail: no email provider yet. Dev-only delivery via the local log; production needs a mailer.
        log.warn({ userId: user.id, link }, 'DEV ONLY password reset link');
      }
      return link;
    },

    async confirmPasswordReset(token: string, next: string) {
      const now = new Date();
      const [reset] = await db
        .select()
        .from(passwordResets)
        .where(and(eq(passwordResets.tokenHash, sha256(token)), isNull(passwordResets.usedAt), gt(passwordResets.expiresAt, now)))
        .limit(1);
      if (!reset) throw new AppError(400, 'INVALID_RESET_TOKEN', 'This reset link is invalid or has expired');
      await db.transaction(async (tx) => {
        await tx.update(passwordResets).set({ usedAt: now }).where(eq(passwordResets.id, reset.id));
        await tx
          .update(users)
          .set({ passwordHash: await hashPassword(next), mustChangePassword: false, devSeed: false })
          .where(eq(users.id, reset.userId));
        await tx.delete(sessions).where(eq(sessions.userId, reset.userId));
      });
      await audit(db, { actorId: reset.userId, action: 'auth.password_reset', targetType: 'user', targetId: reset.userId });
    },
  };
}

export type AuthService = ReturnType<typeof createAuthService>;
