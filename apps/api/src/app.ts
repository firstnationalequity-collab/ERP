import express from 'express';
import cookieParser from 'cookie-parser';
import { env } from './config/env';
import { httpLogger } from './core/logger';
import { errorHandler, notFound } from './core/errors';
import { apiCors, apiHelmet } from './core/http-security';
import { apiRateLimit } from './core/rate-limit';
import { healthRouter, type ReadinessDeps } from './core/health';
import { authRouter } from './core/auth/auth.routes';
import { authenticate, requireCurrentPassword } from './core/auth/middleware';
import { accessRouter } from './core/access/access.routes';
import { settingsRouter } from './core/settings/settings.routes';
import { approvalsRouter } from './core/approvals/approvals.routes';
import { attachmentsRouter } from './core/attachments/attachments.routes';
import { dataImportRouter } from './core/data-import/data-import.routes';
import { auditRouter } from './core/audit/audit.routes';
import { mastersRouter } from './modules/masters/masters.routes';
import { financeRouter } from './modules/finance/finance.routes';
import { procurementRouter } from './modules/procurement/procurement.routes';
import { qcRouter } from './modules/qc/qc.routes';
import { qaRouter } from './modules/qa/qa.routes';
import { salesRouter } from './modules/sales/sales.routes';
import { traceRouter } from './modules/management/trace.routes';
import { trackingRouter } from './modules/management/tracking.routes';
import { departmentReportsRouter } from './modules/management/department-reports.routes';
import { dashboardRouter } from './modules/management/dashboard.routes';
import { productionRouter } from './modules/production/production.routes';
import { inventoryRouter } from './modules/inventory/inventory.routes';

export interface AppOptions {
  /** Tests: allowed CORS origins (default CORS_ORIGIN). */
  corsOrigins?: readonly string[];
  /** Tests: readiness inputs (default: pg-boss state of this process). */
  readiness?: ReadinessDeps;
}

export function createApp(opts: AppOptions = {}): express.Express {
  const app = express();
  app.disable('x-powered-by');
  // Behind nginx the client IP comes from X-Forwarded-For (rate limits, auth events); never trusted otherwise.
  app.set('trust proxy', env.TRUST_PROXY_HOPS);
  app.use(httpLogger);
  app.use(apiHelmet());
  app.use(apiCors(opts.corsOrigins));
  app.use(express.json({ limit: env.BODY_LIMIT }));
  app.use(express.urlencoded({ extended: false, limit: env.BODY_LIMIT }));
  app.use(cookieParser());

  const api = express.Router();
  api.use(healthRouter(opts.readiness));
  api.use(apiRateLimit);

  // Public auth endpoints (login/refresh/logout) and the password-change path.
  api.use('/core/auth', authRouter);
  api.use('/core/data-import', authenticate, requireCurrentPassword, dataImportRouter);
  // Every other router is mounted behind authenticate + requireCurrentPassword; each route checks its permission.
  api.use('/core', authenticate, requireCurrentPassword, accessRouter, settingsRouter, approvalsRouter, attachmentsRouter, auditRouter);
  api.use('/master', authenticate, requireCurrentPassword, mastersRouter);
  api.use('/fin', authenticate, requireCurrentPassword, financeRouter);
  api.use('/purch', authenticate, requireCurrentPassword, procurementRouter);
  api.use('/qc', authenticate, requireCurrentPassword, qcRouter);
  api.use('/qa', authenticate, requireCurrentPassword, qaRouter);
  api.use('/sales', authenticate, requireCurrentPassword, salesRouter);
  api.use('/traceability', authenticate, requireCurrentPassword, traceRouter);
  api.use('/document-tracking', authenticate, requireCurrentPassword, trackingRouter);
  api.use('/department-reports', authenticate, requireCurrentPassword, departmentReportsRouter);
  api.use('/dashboard', authenticate, requireCurrentPassword, dashboardRouter);
  api.use('/prod', authenticate, requireCurrentPassword, productionRouter);
  api.use('/inv', authenticate, requireCurrentPassword, inventoryRouter);

  app.use('/api/v1', api);
  app.use(notFound);
  app.use(errorHandler);
  return app;
}
