CREATE FUNCTION core.inventory_alert_days(c BIGINT, setting TEXT) RETURNS INTEGER LANGUAGE sql STABLE AS $$
  SELECT coalesce((SELECT (value #>> '{}')::integer FROM core.settings WHERE company_id=c AND key=setting),90);
$$;

CREATE FUNCTION core.slow_stock(c BIGINT, d DATE)
RETURNS TABLE(id text, code text, name text, unit text, qty text, last_moved date)
LANGUAGE sql STABLE AS $$
  WITH balances AS (
    SELECT l.item_id, sum(m.qty) AS qty, max(m.movement_date) FILTER (WHERE m.qty<>0) AS last_moved
    FROM inv.stock_movements m JOIN inv.lots l ON l.id=m.lot_id AND l.owner_type='OWN'
    WHERE m.company_id=c AND m.movement_date<=d GROUP BY l.item_id
    HAVING sum(m.qty)>0
  )
  SELECT i.id::text,i.code,i.name,u.code,b.qty::numeric(38,4)::text,b.last_moved
  FROM balances b JOIN master.items i ON i.id=b.item_id
  JOIN master.uoms u ON u.id=i.base_uom_id
  WHERE b.last_moved <= d-core.inventory_alert_days(c, 'inv.alert.slow_moving_days');
$$;

CREATE FUNCTION core.management_dashboard(c BIGINT,u BIGINT,d DATE,p TEXT[],starts DATE,ends DATE,gate_hours INTEGER,stock_alerts BOOLEAN)
RETURNS JSONB LANGUAGE sql STABLE AS $$
  SELECT core.management_dashboard(c,u,d,p,starts,ends,gate_hours)
    || CASE WHEN stock_alerts THEN jsonb_build_object('slowStock', jsonb_build_object(
      'days', core.inventory_alert_days(c,'inv.alert.slow_moving_days'),
      'count', (SELECT count(*) FROM core.slow_stock(c,d)))) ELSE '{}'::jsonb END;
$$;

CREATE OR REPLACE FUNCTION core.dashboard_inventory(c BIGINT,d DATE,with_cost BOOLEAN) RETURNS JSONB LANGUAGE sql STABLE AS $$
  WITH ledger AS MATERIALIZED (
    SELECT m.lot_id,sum(m.qty) AS qty,sum(m.value) AS value
    FROM inv.stock_movements m WHERE m.company_id=c AND m.movement_date<=d GROUP BY m.lot_id
  ), classes AS (
    SELECT i.type,sum(ledger.value) AS value FROM ledger JOIN inv.lots l ON l.id=ledger.lot_id
      JOIN master.items i ON i.id=l.item_id GROUP BY i.type
  ), soon AS MATERIALIZED (
    SELECT l.id,l.lot_no,l.expiry_date,i.name,i.type,u.code AS unit,ledger.qty,ledger.value
    FROM inv.lots l JOIN ledger ON ledger.lot_id=l.id JOIN master.items i ON i.id=l.item_id
      JOIN master.uoms u ON u.id=i.base_uom_id
    WHERE l.company_id=c AND l.expiry_date BETWEEN d AND d+core.inventory_alert_days(c, 'inv.alert.near_expiry_days') AND ledger.qty>0
  ), gl AS (
    SELECT coalesce(sum(l.debit-l.credit),0) AS value FROM fin.journal_entries j JOIN fin.journal_lines l ON l.entry_id=j.id
    WHERE with_cost AND j.company_id=c AND j.entry_date<=d AND j.status IN ('POSTED','REVERSED')
      AND EXISTS (SELECT FROM fin.posting_rules r WHERE r.company_id=c AND r.account_id=l.account_id AND r.account_role='INVENTORY')
  )
  SELECT jsonb_strip_nulls(jsonb_build_object(
    'categories',CASE WHEN with_cost THEN coalesce((SELECT jsonb_object_agg(type,value::text) FROM classes),'{}'::jsonb) END,
    'total',CASE WHEN with_cost THEN (SELECT coalesce(sum(value),0)::numeric(38,2)::text FROM ledger) END,
    'gl',CASE WHEN with_cost THEN (SELECT value::numeric(38,2)::text FROM gl) END,
    'expiringDays',core.inventory_alert_days(c, 'inv.alert.near_expiry_days'),
    'expiringCount',(SELECT count(*) FROM soon),
    'expiringValue',CASE WHEN with_cost THEN (SELECT coalesce(sum(value),0)::numeric(38,2)::text FROM soon) END,
    'retestCount',(SELECT count(*) FROM inv.lots l WHERE l.company_id=c AND l.status='RETEST_DUE')));
$$;

CREATE OR REPLACE FUNCTION core.dashboard_lots(c BIGINT,d DATE,mode TEXT,with_cost BOOLEAN,lim INTEGER,skip INTEGER)
RETURNS JSONB LANGUAGE sql STABLE AS $$
  WITH listed AS MATERIALIZED (
    SELECT l.id,l.lot_no,i.name,u.code AS unit,
      CASE WHEN mode='expiry' THEN l.expiry_date ELSE l.retest_date END AS deadline
    FROM inv.lots l JOIN master.items i ON i.id=l.item_id JOIN master.uoms u ON u.id=i.base_uom_id
    WHERE l.company_id=c AND (mode='expiry' AND l.expiry_date BETWEEN d AND d+core.inventory_alert_days(c, 'inv.alert.near_expiry_days') OR mode='retest' AND l.status='RETEST_DUE')
  ), balances AS (
    SELECT m.lot_id,sum(m.qty) AS qty,sum(m.value) AS value
    FROM inv.stock_movements m JOIN listed l ON l.id=m.lot_id
    WHERE m.company_id=c AND m.movement_date<=d GROUP BY m.lot_id
  ), candidates AS MATERIALIZED (
    SELECT l.*,coalesce(b.qty,0)::numeric(38,4) AS qty,coalesce(b.value,0)::numeric(38,2) AS value
    FROM listed l LEFT JOIN balances b ON b.lot_id=l.id WHERE mode='retest' OR b.qty>0
  )
  SELECT jsonb_build_object('total',(SELECT count(*) FROM candidates),
    'items',coalesce((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id',id::text,'number',lot_no,
      'name',name,'unit',unit,'date',deadline,'qty',qty::text,'value',CASE WHEN with_cost THEN value::text END)) ORDER BY deadline,id)
      FROM (SELECT * FROM candidates ORDER BY deadline,id LIMIT lim OFFSET skip) x),'[]'::jsonb));
$$;
