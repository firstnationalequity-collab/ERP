// M10 security review: every route behind a login declares a permission key (CLAUDE.md "routes (validate +
// permission)"). Walks the real app's router tree: a route passes when a permission check made by
// requirePermission / requireAnyPermission runs before its handler, on the route itself or on its router.
// The only exceptions are listed below with the reason; a new route without a check fails this test.
import type { Router } from 'express';
import { describe, expect, it } from 'vitest';
import { createApp } from '../app';
import { authenticate } from '../core/auth/middleware';
import { isPermissionCheck } from '../core/rbac/require-permission';

interface Layer {
  handle: unknown;
  regexp?: RegExp;
  route?: { path: string; methods: Record<string, boolean>; stack: Layer[] };
  name?: string;
}

interface Found {
  route: string;
  authenticated: boolean;
  permission: boolean;
}

/** Readable mount path from an Express 4 layer regexp, e.g. /^\/api\/v1\/?(?=\/|$)/i → /api/v1. */
function mountPath(re: RegExp | undefined): string {
  if (!re || re.source === '^\\/?(?=\\/|$)') return '';
  return re.source
    .replace(/^\^/, '')
    .replace(/\\\/\?\(\?=\\\/\|\$\)$/, '')
    .replace(/\\\//g, '/');
}

function walk(stack: Layer[], prefix: string, authed: boolean, permitted: boolean, out: Found[]): void {
  let auth = authed;
  let perm = permitted;
  for (const layer of stack) {
    if (layer.route) {
      const handlers = layer.route.stack.map((l) => l.handle);
      const methods = Object.keys(layer.route.methods).map((m) => m.toUpperCase()).join(',');
      out.push({
        route: `${methods} ${prefix}${layer.route.path}`,
        authenticated: auth || handlers.includes(authenticate),
        permission: perm || handlers.some(isPermissionCheck),
      });
      continue;
    }
    const nested = (layer.handle as Partial<Router> & { stack?: Layer[] }).stack;
    if (nested) {
      // A router mounted with app.use(path, ...middleware, router): the middleware layers come first in this stack.
      walk(nested, prefix + mountPath(layer.regexp), auth, perm, out);
      continue;
    }
    // Plain middleware applies to every later layer of this stack that its path matches.
    const path = mountPath(layer.regexp);
    if (path === '' && layer.handle === authenticate) auth = true;
    if (path === '' && isPermissionCheck(layer.handle)) perm = true;
    if (path !== '' && layer.handle === authenticate) {
      // app.use('/x', authenticate, ...) is registered as separate layers with the same path: model it by
      // marking the routers mounted on the same path below as authenticated.
      authedPaths.add(prefix + path);
    }
  }
}

const authedPaths = new Set<string>();

/** Public by design, or for any signed-in user about themselves (reason per entry). */
const NO_PERMISSION_KEY: Record<string, string> = {
  'GET /api/v1/health': 'liveness probe',
  'GET /api/v1/ready': 'readiness probe',
  'POST /api/v1/core/auth/login': 'sign in',
  'POST /api/v1/core/auth/refresh': 'refresh cookie',
  'POST /api/v1/core/auth/logout': 'sign out',
  'GET /api/v1/core/auth/me': 'own profile and keys (signed in)',
  'POST /api/v1/core/auth/change-password': 'own password (signed in)',
  // The key depends on the record the attachment belongs to: attachments.service checks the record type's
  // read / write key (FORBIDDEN, idempotency-attachments.test.ts).
  'POST /api/v1/core/attachments/:recordTable/:recordId': 'per-record key in attachments.service',
  'GET /api/v1/core/attachments/:recordTable/:recordId': 'per-record key in attachments.service',
  'GET /api/v1/core/attachment-files/:id': 'per-record key in attachments.service',
  'POST /api/v1/core/attachment-files/:id/void': 'per-record key in attachments.service (+ QA countersign for GMP files)',
  // Document number search: each result type is shown only to holders of its view key (decision M9, 0066).
  'GET /api/v1/dashboard/search': 'results scoped by view keys in the search service',
};

function routes(): Found[] {
  const app = createApp() as unknown as { _router: { stack: Layer[] } };
  const out: Found[] = [];
  authedPaths.clear();
  walk(app._router.stack, '', false, false, out);
  return out.map((r) => ({
    ...r,
    authenticated: r.authenticated || [...authedPaths].some((p) => r.route.split(' ')[1]!.startsWith(`${p}/`)),
  }));
}

describe('every route declares its permission', () => {
  const all = routes();

  it('finds the whole API (sanity check of the walk)', () => {
    expect(all.length).toBeGreaterThan(200);
    expect(all.map((r) => r.route)).toContain('POST /api/v1/core/auth/login');
  });

  it('has a permission check on every route except the listed public / self-service ones', () => {
    const missing = all.filter((r) => !r.permission && !(r.route in NO_PERMISSION_KEY)).map((r) => r.route);
    expect(missing).toEqual([]);
  });

  it('requires a login on every route except sign-in, refresh, sign-out and the probes', () => {
    const publicRoutes = ['GET /api/v1/health', 'GET /api/v1/ready', 'POST /api/v1/core/auth/login', 'POST /api/v1/core/auth/refresh', 'POST /api/v1/core/auth/logout'];
    const open = all.filter((r) => !r.authenticated && !publicRoutes.includes(r.route)).map((r) => r.route);
    expect(open).toEqual([]);
  });

  it('keeps the exception list honest: every listed route exists', () => {
    const names = new Set(all.map((r) => r.route));
    expect(Object.keys(NO_PERMISSION_KEY).filter((k) => !names.has(k))).toEqual([]);
  });
});
