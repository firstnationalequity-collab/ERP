// Price lookup (M5 task 2; 0044): the price of an item in a unit on a day. The customer's own active list wins over
// the general list. The same rule will price quotations and sales orders.
import { useState } from 'react';
import dayjs from 'dayjs';
import { Alert, DatePicker, Descriptions, Input, Space } from 'antd';
import { useQuery } from '@tanstack/react-query';
import type { PriceLookupDto } from '@albert/shared';
import { api, ApiRequestError } from '../../api/client';
import { PageHeader } from '../../components/PageHeader';
import { RefLabel, RefSelect } from '../../components/RefSelect';
import { companyToday, formatDate, formatRate, toBusinessDate } from '../../lib/format';
import { buildQuery } from '../../lib/query';

export function PriceLookupPage() {
  const [customerId, setCustomerId] = useState<string | undefined>();
  const [itemId, setItemId] = useState<string | undefined>();
  const [uomId, setUomId] = useState<string | undefined>();
  const [currency, setCurrency] = useState('PKR');
  const [on, setOn] = useState(companyToday());
  const ready = !!itemId && !!uomId && /^[A-Z]{3}$/.test(currency);
  const lookup = useQuery({
    queryKey: ['master', 'prices', customerId, itemId, uomId, currency, on],
    enabled: ready,
    retry: false,
    queryFn: () => api<PriceLookupDto>(`/master/prices${buildQuery({ customerId, itemId, uomId, currency, on })}`),
  });
  const p = lookup.data;
  const notFound = lookup.error instanceof ApiRequestError && lookup.error.code === 'PRICE_NOT_FOUND' ? lookup.error : null;
  return (
    <>
      <PageHeader title="Price lookup">
        The price of an item on a day: the customer&apos;s own price list first, then the general list. Leave the customer empty for the general price.
      </PageHeader>
      <Space wrap style={{ marginBottom: 16 }}>
        <div style={{ width: 300 }}>
          <RefSelect path="/master/customers" aria-label="Customer" placeholder="Customer (optional)" value={customerId} onChange={setCustomerId} />
        </div>
        <div style={{ width: 300 }}>
          <RefSelect path="/master/items" params={{ type: 'FG' }} aria-label="Item" placeholder="Item" value={itemId} onChange={setItemId} />
        </div>
        <div style={{ width: 160 }}>
          <RefSelect path="/master/uoms" params={{ active: 'active' }} aria-label="Unit" placeholder="Unit" value={uomId} onChange={setUomId} />
        </div>
        <Input aria-label="Currency" style={{ width: 90 }} value={currency} maxLength={3} onChange={(e) => setCurrency(e.target.value.toUpperCase())} />
        <DatePicker aria-label="On" format="DD-MM-YYYY" allowClear={false} value={dayjs(on)} onChange={(d) => d && setOn(toBusinessDate(d))} />
      </Space>
      {!ready && <Alert type="info" showIcon message="Choose an item and a unit." />}
      {notFound && <Alert type="warning" showIcon message="No price" description={notFound.message} />}
      {lookup.error && !notFound && <Alert type="error" showIcon message={lookup.error.message} />}
      {p && (
        <Descriptions bordered size="small" column={1} style={{ maxWidth: 560 }}>
          <Descriptions.Item label="Unit price">
            <b>
              {p.currency} {formatRate(p.unitPrice)}
            </b>
          </Descriptions.Item>
          <Descriptions.Item label="From">{p.source === 'CUSTOMER' ? 'Customer price list' : 'General price list'}</Descriptions.Item>
          <Descriptions.Item label="Price list">
            <RefLabel path="/master/price-lists" id={p.priceListId} />
          </Descriptions.Item>
          <Descriptions.Item label="List valid">
            {formatDate(p.validFrom)} – {p.validTo ? formatDate(p.validTo) : 'open-ended'}
          </Descriptions.Item>
          <Descriptions.Item label="Price on">{formatDate(p.on)}</Descriptions.Item>
          <Descriptions.Item label="MRP cap (this unit)">
            {p.mrp ? formatRate(p.mrp) : p.mrpWarning === 'MRP_MISSING' ? 'No MRP recorded (Regulatory to enter it)' : 'Not checked (not PKR)'}
          </Descriptions.Item>
        </Descriptions>
      )}
    </>
  );
}
