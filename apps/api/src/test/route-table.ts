// The real app's route table, read from Express 4's router tree (used by __tests__/route-permissions and
// __tests__/every-screen-loads). For each route: whether a login is required, and the permission checks that run
// before its handler, on the route itself or on a router it is mounted under.
import type { Router } from 'express';
import type { PermissionKey } from '@albert/shared';
import { createApp } from '../app';
import { authenticate } from '../core/auth/middleware';
import { permissionKeysOf } from '../core/rbac/require-permission';

interface Layer {
  handle: unknown;
  regexp?: RegExp;
  route?: { path: string; methods: Record<string, boolean>; stack: Layer[] };
}

export interface RouteEntry {
  /** "GET /api/v1/fin/accounts" (methods comma separated). */
  route: string;
  method: string;
  path: string;
  authenticated: boolean;
  /** Every check must pass; each check accepts any one of its keys. Empty: no permission check. */
  checks: (readonly PermissionKey[])[];
}

/** Readable mount path from an Express 4 layer regexp, e.g. /^\/api\/v1\/?(?=\/|$)/i → /api/v1. */
function mountPath(re: RegExp | undefined): string {
  if (!re || re.source === '^\\/?(?=\\/|$)') return '';
  return re.source
    .replace(/^\^/, '')
    .replace(/\\\/\?\(\?=\\\/\|\$\)$/, '')
    .replace(/\\\//g, '/');
}

function walk(
  stack: Layer[],
  prefix: string,
  authed: boolean,
  inherited: (readonly PermissionKey[])[],
  out: RouteEntry[],
  authedPaths: Set<string>,
): void {
  let auth = authed;
  const checks = [...inherited];
  for (const layer of stack) {
    if (layer.route) {
      const handlers = layer.route.stack.map((l) => l.handle);
      const own = handlers.map(permissionKeysOf).filter((k): k is readonly PermissionKey[] => k !== undefined);
      const methods = Object.keys(layer.route.methods).map((m) => m.toUpperCase()).join(',');
      const path = `${prefix}${layer.route.path}`;
      out.push({
        route: `${methods} ${path}`,
        method: methods,
        path,
        authenticated: auth || handlers.includes(authenticate),
        checks: [...checks, ...own],
      });
      continue;
    }
    const nested = (layer.handle as Partial<Router> & { stack?: Layer[] }).stack;
    if (nested) {
      // A router mounted with app.use(path, ...middleware, router): the middleware layers come first in this stack.
      walk(nested, prefix + mountPath(layer.regexp), auth, checks, out, authedPaths);
      continue;
    }
    // Plain middleware applies to every later layer of this stack that its path matches.
    const path = mountPath(layer.regexp);
    const keys = permissionKeysOf(layer.handle);
    if (path === '' && layer.handle === authenticate) auth = true;
    if (path === '' && keys) checks.push(keys);
    if (path !== '' && layer.handle === authenticate) {
      // app.use('/x', authenticate, ...) is registered as separate layers with the same path: model it by
      // marking the routers mounted on the same path below as authenticated.
      authedPaths.add(prefix + path);
    }
  }
}

/** Every route of createApp(), in registration order. */
export function routeTable(): RouteEntry[] {
  const app = createApp() as unknown as { _router: { stack: Layer[] } };
  const out: RouteEntry[] = [];
  const authedPaths = new Set<string>();
  walk(app._router.stack, '', false, [], out, authedPaths);
  return out.map((r) => ({
    ...r,
    authenticated: r.authenticated || [...authedPaths].some((p) => r.path.startsWith(`${p}/`)),
  }));
}

/** True when a user holding `keys` passes every permission check of the route. */
export function allowedFor(entry: RouteEntry, keys: ReadonlySet<string>): boolean {
  return entry.checks.every((anyOf) => anyOf.some((k) => keys.has(k)));
}
