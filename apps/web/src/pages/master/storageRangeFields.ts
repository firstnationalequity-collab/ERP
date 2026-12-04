import type { StorageRanges } from '@albert/shared';
import type { FieldDef } from '../../components/DocForm';

export const storageRangeFields: FieldDef[] = [
  { name: 'minTemperature', label: 'Minimum temperature (°C)', kind: 'decimal', nullable: true },
  { name: 'maxTemperature', label: 'Maximum temperature (°C)', kind: 'decimal', nullable: true },
  { name: 'minHumidity', label: 'Minimum relative humidity (%)', kind: 'decimal', nullable: true },
  { name: 'maxHumidity', label: 'Maximum relative humidity (%)', kind: 'decimal', nullable: true },
];
export const storageRangeValues = ({ minTemperature, maxTemperature, minHumidity, maxHumidity }: StorageRanges) =>
  ({ minTemperature, maxTemperature, minHumidity, maxHumidity });
