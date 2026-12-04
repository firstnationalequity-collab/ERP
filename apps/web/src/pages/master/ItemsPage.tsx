// Items (M2 task 3b): created DRAFT; GMP types (RM, PM, API, EXCIPIENT, BULK, FG) are activated by QA
// (master.item.approve), others by another item keeper. Shelf life, retest, storage and controlled status of an
// active GMP item change only with a QA countersign (the API asks; the form collects it).
import {
  CreateItemRequest,
  GmpItemTypes,
  ItemStatus,
  ItemType,
  StorageZone,
  UpdateItemRequest,
  type ItemDto,
} from '@albert/shared';
import { Tag } from 'antd';
import { statusFilter } from '../../components/DataTable';
import { RefLabel } from '../../components/RefSelect';
import { StatusTag } from '../../components/StatusTag';
import type { FieldDef } from '../../components/DocForm';
import { MasterPage, enumOptions, yesNo } from './MasterPage';
import { storageRangeFields, storageRangeValues } from './storageRangeFields';

const commonFields: FieldDef[] = [
  { name: 'name', label: 'Name', kind: 'text' },
  { name: 'categoryId', label: 'Category', kind: 'ref', path: '/master/item-categories', params: { active: 'active' } },
  { name: 'taxCodeId', label: 'Tax code', kind: 'ref', path: '/master/tax-codes', params: { active: 'active' }, nullable: true },
  { name: 'minStockQty', label: 'Minimum stock (base unit)', kind: 'decimal', nullable: true },
  { name: 'shelfLifeDays', label: 'Shelf life (days; materials)', kind: 'int', nullable: true },
  // Owner 2026-12-01 (0058): FG expiry = last day of (mfg month + months − 1).
  { name: 'shelfLifeMonths', label: 'Shelf life (months; FG only)', kind: 'int', nullable: true },
  { name: 'retestDays', label: 'Retest period (days)', kind: 'int', nullable: true },
  { name: 'storageZone', label: 'Storage condition', kind: 'select', options: enumOptions(StorageZone) },
  ...storageRangeFields,
  { name: 'isControlled', label: 'Controlled substance', kind: 'switch' },
  // Owner 2026-12-04 (PRD-06; 0098): printed PM is reconciled per batch.
  { name: 'isPrinted', label: 'Printed packaging (PM only; reconciled per batch)', kind: 'switch' },
];

export function ItemsPage() {
  return (
    <MasterPage<ItemDto, typeof CreateItemRequest, typeof UpdateItemRequest>
      config={{
        title: 'Items',
        intro: 'New items start as DRAFT. QA activates GMP items (RM, PM, API, excipient, bulk, FG); another item keeper activates spares and consumables.',
        path: '/master/items',
        noun: 'item',
        manageKey: 'master.item.manage',
        activateKeys: ['master.item.approve', 'master.item.manage'],
        countersignBy: 'QA Manager',
        filters: [statusFilter(ItemStatus), { name: 'type', label: 'Type', options: enumOptions(ItemType) }],
        columns: [
          { key: 'code', title: 'Code' },
          { key: 'name', title: 'Name' },
          { key: 'type', title: 'Type', render: (r) => <>{r.type} {GmpItemTypes.includes(r.type) && <Tag>GMP</Tag>}</> },
          { key: 'categoryId', title: 'Category', render: (r) => <RefLabel path="/master/item-categories" id={r.categoryId} /> },
          { key: 'baseUomId', title: 'Base UoM', render: (r) => <RefLabel path="/master/uoms" id={r.baseUomId} /> },
          { key: 'minStockQty', title: 'Minimum stock' },
          { key: 'shelfLifeDays', title: 'Shelf life (d)' },
          { key: 'shelfLifeMonths', title: 'Shelf life (m)' },
          { key: 'retestDays', title: 'Retest (d)' },
          { key: 'storageZone', title: 'Storage', render: (r) => r.storageZone.replace(/_/g, ' ') },
          { key: 'isControlled', title: 'Controlled', render: (r) => (r.isControlled ? <Tag color="red">CONTROLLED</Tag> : ''), exportValue: (r) => yesNo(r.isControlled) },
          { key: 'isPrinted', title: 'Printed', render: (r) => (r.isPrinted ? <Tag color="purple">PRINTED</Tag> : ''), exportValue: (r) => yesNo(r.isPrinted) },
          { key: 'qcRequired', title: 'QC', render: (r) => (r.qcRequired ? <Tag>QC</Tag> : <Tag color="default">no QC</Tag>), exportValue: (r) => yesNo(r.qcRequired) },
          { key: 'status', title: 'Status', render: (r) => <StatusTag status={r.status} /> },
        ],
        isActive: (r) => r.status === 'ACTIVE',
        create: {
          schema: CreateItemRequest,
          initial: { storageZone: 'AMBIENT', isControlled: false, isPrinted: false },
          intro: 'Code, type and base unit cannot be changed later. RM, PM, API and excipients need QC on receipt; other types do not (QA can change it later).',
          fields: [
            { name: 'code', label: 'Code', kind: 'text' },
            { name: 'type', label: 'Type', kind: 'select', options: enumOptions(ItemType) },
            { name: 'baseUomId', label: 'Base unit', kind: 'ref', path: '/master/uoms', params: { active: 'active' } },
            ...commonFields,
          ],
        },
        edit: {
          schema: UpdateItemRequest,
          readOnly: (r) => [
            { label: 'Code', value: r.code },
            { label: 'Type', value: r.type },
            { label: 'Base unit', value: <RefLabel path="/master/uoms" id={r.baseUomId} /> },
            { label: 'Status', value: <StatusTag status={r.status} /> },
          ],
          initial: (r) => ({
            name: r.name,
            categoryId: r.categoryId,
            taxCodeId: r.taxCodeId ?? '',
            minStockQty: r.minStockQty,
            shelfLifeDays: r.shelfLifeDays,
            shelfLifeMonths: r.shelfLifeMonths,
            retestDays: r.retestDays,
            storageZone: r.storageZone,
            ...storageRangeValues(r),
            isControlled: r.isControlled,
            isPrinted: r.isPrinted,
            qcRequired: r.qcRequired,
          }),
          // Owner 2026-11-25 (answer 4): after DRAFT, changing whether the item needs QC takes a QA countersign.
          fields: () => [...commonFields, { name: 'qcRequired', label: 'Needs QC on receipt (sample + QC decision)', kind: 'switch' }],
        },
      }}
    />
  );
}
