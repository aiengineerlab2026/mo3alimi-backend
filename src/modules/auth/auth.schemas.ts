import { z } from 'zod';

export const roleSchema = z.enum(['admin', 'teacher', 'student', 'organization']);
export const password = z.string().min(12, 'Password must be at least 12 characters').max(128);
export const username = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9_.-]{3,32}$/, '3-32 characters: letters, digits, . _ -');

export const publicUser = z.object({
  id: z.uuid(),
  username: z.string(),
  displayName: z.string(),
  role: roleSchema,
  locale: z.string(),
  mustChangePassword: z.boolean(),
});
export type PublicUser = z.infer<typeof publicUser>;

export const registerBody = z.object({
  role: z.enum(['teacher', 'student']), // admins are never self-registered; ponytail: organization sign-up off for now, add it back here to reopen
  username,
  email: z.email().trim().toLowerCase().max(254),
  displayName: z.string().trim().min(1).max(80),
  password,
  locale: z.enum(['ar', 'en']).default('ar'),
  grade: z.string().trim().max(40).default(''), // students only; ignored for other roles
});

export const loginBody = z.object({
  username: z.string().trim().toLowerCase().min(1).max(254), // username or email
  password: z.string().min(1).max(128),
});

export const sessionResponse = z.object({ token: z.string(), expiresAt: z.iso.datetime(), user: publicUser });

export const profile = z.object({ username: z.string(), displayName: z.string(), email: z.string().nullable() });
export const profileBody = z.object({
  displayName: z.string().trim().min(1).max(80),
  email: z.email().trim().toLowerCase().max(254),
  // Required only when the email changes: an email can reset the password, so changing it is re-authenticated.
  currentPassword: z.string().min(1).max(128).optional(),
});
