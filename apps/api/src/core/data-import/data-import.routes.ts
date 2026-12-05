import { Router } from 'express';
import { CheckImportRequest, DataImportKind, RunImportRequest, importCatalog, importPermissions } from '@albert/shared';
import { asyncHandler, authOf, requestMeta } from '../auth/middleware';
import { idempotent } from '../idempotency/idempotency';
import { AppError } from '../errors';
import { requireAnyPermission } from '../rbac/require-permission';
import * as service from './data-import.service';

export const dataImportRouter = Router();
const access = requireAnyPermission('core.settings.manage', ...importPermissions.filter((key) => key !== 'core.settings.manage'));
dataImportRouter.get('/', access, asyncHandler(async (req, res) => { res.json(service.importTypes(authOf(req))); }));
dataImportRouter.get('/log', access, asyncHandler(async (req, res) => { res.json(await service.importLog(authOf(req))); }));
dataImportRouter.get('/:kind/template', access, asyncHandler(async (req, res) => {
  const kind = DataImportKind.parse(req.params.kind);
  res.attachment(`${kind.toLowerCase()}.xlsx`).send(await service.downloadTemplate(authOf(req), kind));
}));
dataImportRouter.post('/:kind/dry-run', access, asyncHandler(async (req, res) => {
  res.json(await service.dryRunImport(authOf(req), DataImportKind.parse(req.params.kind), CheckImportRequest.parse(req.body)));
}));
const postingImport = idempotent();
dataImportRouter.post('/:kind/import', access, (req, res, next) => {
  const kind = DataImportKind.parse(req.params.kind);
  if (!authOf(req).permissions.has(importCatalog[kind].permission)) return next(new AppError('FORBIDDEN', 'You cannot import this type of record'));
  if (kind.startsWith('OPENING_')) return postingImport(req, res, next);
  next();
}, asyncHandler(async (req, res) => {
  res.status(201).json(await service.runImport(authOf(req), DataImportKind.parse(req.params.kind), RunImportRequest.parse(req.body), requestMeta(req)));
}));
