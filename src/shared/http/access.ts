import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AppError } from './errors.js';

export type Role = 'student' | 'teacher' | 'admin' | 'organization';

export interface AuthUser {
  id: string;
  sessionId: string;
  username: string;
  displayName: string;
  role: Role;
  locale: string;
  mustChangePassword: boolean;
}

/**
 * Every route must state who may call it. Role checks here are coarse;
 * resource-level checks (course membership, ownership) belong in the service layer.
 */
export type RouteAccess = 'public' | { roles: readonly Role[]; allowPendingPasswordChange?: boolean };

declare module 'fastify' {
  interface FastifyContextConfig {
    access?: RouteAccess;
  }
  interface FastifyRequest {
    user?: AuthUser;
  }
}

export const requireUser = (req: FastifyRequest): AuthUser => {
  if (!req.user) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication required');
  return req.user;
};

export function enforceRouteAccess(app: FastifyInstance, authenticate: (token: string) => Promise<AuthUser | null>) {
  // Startup gate: a route without an access declaration cannot be registered.
  app.addHook('onRoute', (route) => {
    if (!route.config?.access) {
      throw new Error(`Route ${String(route.method)} ${route.url} must declare config.access`);
    }
  });

  app.addHook('onRequest', async (req) => {
    const access = req.routeOptions.config.access;
    if (access === undefined || access === 'public') return; // undefined = unmatched route -> 404 handler

    const header = req.headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const user = token ? await authenticate(token) : null;
    if (!user) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication required');
    if (!access.roles.includes(user.role)) throw new AppError(403, 'FORBIDDEN', 'You do not have access to this resource');
    if (user.mustChangePassword && !access.allowPendingPasswordChange) {
      throw new AppError(403, 'PASSWORD_CHANGE_REQUIRED', 'Change your password to continue');
    }
    req.user = user;
  });
}
