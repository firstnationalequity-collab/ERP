ALTER TABLE master.items
  ADD COLUMN min_temperature NUMERIC(6,2),
  ADD COLUMN max_temperature NUMERIC(6,2),
  ADD COLUMN min_humidity NUMERIC(6,2),
  ADD COLUMN max_humidity NUMERIC(6,2),
  ADD CONSTRAINT items_storage_temperature CHECK ((min_temperature IS NULL AND max_temperature IS NULL) OR
    (min_temperature IS NOT NULL AND max_temperature IS NOT NULL AND min_temperature >= -273.15 AND max_temperature <= 1000 AND min_temperature <= max_temperature)),
  ADD CONSTRAINT items_storage_humidity CHECK ((min_humidity IS NULL AND max_humidity IS NULL) OR
    (min_humidity IS NOT NULL AND max_humidity IS NOT NULL AND min_humidity >= 0 AND max_humidity <= 100 AND min_humidity <= max_humidity));

ALTER TABLE master.locations
  ADD COLUMN min_temperature NUMERIC(6,2),
  ADD COLUMN max_temperature NUMERIC(6,2),
  ADD COLUMN min_humidity NUMERIC(6,2),
  ADD COLUMN max_humidity NUMERIC(6,2),
  ADD CONSTRAINT locations_storage_temperature CHECK ((min_temperature IS NULL AND max_temperature IS NULL) OR
    (min_temperature IS NOT NULL AND max_temperature IS NOT NULL AND min_temperature >= -273.15 AND max_temperature <= 1000 AND min_temperature <= max_temperature)),
  ADD CONSTRAINT locations_storage_humidity CHECK ((min_humidity IS NULL AND max_humidity IS NULL) OR
    (min_humidity IS NOT NULL AND max_humidity IS NOT NULL AND min_humidity >= 0 AND max_humidity <= 100 AND min_humidity <= max_humidity));

CREATE FUNCTION master.require_item_storage_range_countersign() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'DRAFT' AND master.is_gmp_item_type(NEW.type)
    AND (NEW.min_temperature, NEW.max_temperature, NEW.min_humidity, NEW.max_humidity)
      IS DISTINCT FROM (OLD.min_temperature, OLD.max_temperature, OLD.min_humidity, OLD.max_humidity)
    AND NOT EXISTS (
      SELECT FROM core.e_signatures s WHERE s.record_table='master.items' AND s.record_id=NEW.id::text
        AND s.meaning='APPROVED' AND s.tx_id=txid_current() AND s.user_id<>NEW.updated_by
        AND core.user_holds_key(s.user_id, 'master.item.approve')
    ) THEN
    RAISE EXCEPTION 'COUNTERSIGN_REQUIRED: changing an item storage range needs QA countersign' USING ERRCODE='P0001';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER require_item_storage_range_countersign AFTER UPDATE ON master.items
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION master.require_item_storage_range_countersign();
