// RBAC: every route declares the permission key it needs (CLAUDE.md "routes (validate + permission)").
// Place after `authenticate`. Permissions are loaded per request (auth.service), so revocation is immediate.
// Every middleware made here is remembered with its keys, so tests can prove each route has one
// (__tests__/route-permissions) and call every screen as every role (__tests__/every-screen-loads).
import type { RequestHandler } from 'express';
import type { PermissionKey } from '@albert/shared';
import { AppError } from '../errors';

const permissionChecks = new WeakMap<RequestHandler, readonly PermissionKey[]>();

/** True for a middleware made by requirePermission / requireAnyPermission. */
export function isPermissionCheck(fn: unknown): boolean {
  return typeof fn === 'function' && permissionChecks.has(fn as RequestHandler);
}

/** The keys a permission-check middleware accepts (any one of them), or undefined for any other function. */
export function permissionKeysOf(fn: unknown): readonly PermissionKey[] | undefined {
  return typeof fn === 'function' ? permissionChecks.get(fn as RequestHandler) : undefined;
}

function remember(fn: RequestHandler, keys: readonly PermissionKey[]): RequestHandler {
  permissionChecks.set(fn, keys);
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
  }, [key]);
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
  }, keys);
}
