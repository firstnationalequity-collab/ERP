// RBAC: every route declares the permission key it needs (CLAUDE.md "routes (validate + permission)").
// Place after `authenticate`. Permissions are loaded per request (auth.service), so revocation is immediate.
// Every middleware made here is remembered, so a test can prove each route has one (__tests__/route-permissions).
import type { RequestHandler } from 'express';
import type { PermissionKey } from '@albert/shared';
import { AppError } from '../errors';

const permissionChecks = new WeakSet<RequestHandler>();

/** True for a middleware made by requirePermission / requireAnyPermission. */
export function isPermissionCheck(fn: unknown): boolean {
  return typeof fn === 'function' && permissionChecks.has(fn as RequestHandler);
}

function remember(fn: RequestHandler): RequestHandler {
  permissionChecks.add(fn);
  return fn;
}

/** The user must hold `key`. 403 FORBIDDEN otherwise. */
export function requirePermission(key: PermissionKey): RequestHandler {
  return remember((req, _res, next) => {
    if (!req.auth) {
      next(new AppError('UNAUTHENTICATED', 'Not signed in'));
      return;
    }
    if (!req.auth.permissions.has(key)) {
      next(new AppError('FORBIDDEN', 'You do not have permission for this action', { permission: key }));
      return;
    }
    next();
  });
}

/** The user must hold at least one of `keys` (e.g. reading the role list for user admin). */
export function requireAnyPermission(...keys: [PermissionKey, ...PermissionKey[]]): RequestHandler {
  return remember((req, _res, next) => {
    if (!req.auth) {
      next(new AppError('UNAUTHENTICATED', 'Not signed in'));
      return;
    }
    if (!keys.some((k) => req.auth?.permissions.has(k))) {
      next(new AppError('FORBIDDEN', 'You do not have permission for this action', { permission: keys }));
      return;
    }
    next();
  });
}
