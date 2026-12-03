-- M10 item 7 (03-12-2026): indexes for the list and report queries that grow fastest. Indexes only: no table,
-- constraint, trigger or data changes. Found by listing foreign keys without an index on the large tables and
-- reading the report repositories.

-- Customer ledger / AR from the GL (finance ar.repo) and vendor ledger / AP: journal lines by party.
CREATE INDEX journal_lines_customer_idx ON fin.journal_lines (customer_id, entry_id) WHERE customer_id IS NOT NULL;
CREATE INDEX journal_lines_vendor_idx ON fin.journal_lines (vendor_id, entry_id) WHERE vendor_id IS NOT NULL;
-- WIP and cost per batch (production close, batch cost report, output checks).
CREATE INDEX journal_lines_production_order_idx ON fin.journal_lines (production_order_id) WHERE production_order_id IS NOT NULL;
-- Trial balance / GL filtered by cost centre.
CREATE INDEX journal_lines_cost_center_idx ON fin.journal_lines (cost_center_id) WHERE cost_center_id IS NOT NULL;
-- Period close checklist and period reports.
CREATE INDEX journal_entries_period_idx ON fin.journal_entries (period_id);

-- (The audit trail viewer's filters by user, table and time are already indexed by 0000 / 0006.)
-- Authentication log by session (session revocation review).
CREATE INDEX auth_events_session_idx ON core.auth_events (session_id) WHERE session_id IS NOT NULL;

-- Toll stock per customer (customer-owned lots).
CREATE INDEX lots_owner_customer_idx ON inv.lots (owner_customer_id) WHERE owner_customer_id IS NOT NULL;

-- GRN lists by vendor and item history (traceability backward to the vendor).
CREATE INDEX grns_vendor_idx ON purch.grns (vendor_id);
CREATE INDEX grn_lines_item_idx ON purch.grn_lines (item_id);
