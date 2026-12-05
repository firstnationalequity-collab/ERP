// M10 security review: every route behind a login declares a permission key (CLAUDE.md "routes (validate +
// permission)"). Walks the real app's router tree: a route passes when a permission check made by
// requirePermission / requireAnyPermission runs before its handler, on the route itself or on its router.
// The only exceptions are listed below with the reason; a new route without a check fails this test.
// The walk itself is test/route-table.ts.
import { describe, expect, it } from 'vitest';
import { routeTable } from '../test/route-table';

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

describe('every route declares its permission', () => {
  const all = routeTable().map((r) => ({ route: r.route, authenticated: r.authenticated, permission: r.checks.length > 0 }));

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
