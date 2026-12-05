import { Router } from 'express';
import { CheckImportRequest, DataImportKind, RunImportRequest, importPermissions } from '@albert/shared';
import { asyncHandler, authOf } from '../auth/middleware';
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
dataImportRouter.post('/:kind/import', access, asyncHandler(async (req, res) => {
  res.status(201).json(await service.runImport(authOf(req), DataImportKind.parse(req.params.kind), RunImportRequest.parse(req.body)));
}));
