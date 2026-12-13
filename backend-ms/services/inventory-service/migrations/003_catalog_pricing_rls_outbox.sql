ALTER TABLE inventory.inventory_items ADD COLUMN IF NOT EXISTS name VARCHAR(255) NOT NULL DEFAULT '';
ALTER TABLE inventory.inventory_items ADD COLUMN IF NOT EXISTS unit_price NUMERIC(12, 2) NOT NULL DEFAULT 0;

UPDATE inventory.inventory_items SET unit_price = 100.00, name = COALESCE(NULLIF(name, ''), 'Standard Product 1') WHERE product_id = 'prod-1' AND unit_price = 0;
UPDATE inventory.inventory_items SET unit_price = 50.00, name = COALESCE(NULLIF(name, ''), 'Standard Product 2') WHERE product_id = 'prod-2' AND unit_price = 0;

INSERT INTO inventory.inventory_items (product_id, tenant_id, sku, name, unit_price, available_quantity, reserved_quantity, total_quantity)
VALUES
  ('prod-in-stock', 'default', 'PROD-IN-STOCK', 'In-Stock Product', 100.00, 100, 0, 100),
  ('prod-laptop', 'default', 'PROD-LAPTOP', 'Enterprise Laptop', 1200.00, 25, 0, 25),
  ('prod-item-1', 'default', 'PROD-ITEM-1', 'Catalog Item 1', 50.00, 100, 0, 100),
  ('p1', 'default', 'SKU-P1', 'Catalog P1', 10.00, 100, 0, 100)
ON CONFLICT (product_id) DO NOTHING;

CREATE TABLE IF NOT EXISTS inventory.outbox_events (
    id VARCHAR(64) PRIMARY KEY,
    tenant_id VARCHAR(64) NOT NULL DEFAULT 'default',
    aggregate_id VARCHAR(128) NOT NULL,
    routing_key VARCHAR(150) NOT NULL,
    event_name VARCHAR(150) NOT NULL,
    payload JSONB NOT NULL,
    version INT NOT NULL DEFAULT 1,
    status VARCHAR(24) NOT NULL DEFAULT 'PENDING',
    attempts INT NOT NULL DEFAULT 0,
    next_attempt_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    published_at TIMESTAMP WITH TIME ZONE,
    last_error TEXT,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_inventory_outbox_pending ON inventory.outbox_events(status, next_attempt_at, created_at) WHERE status IN ('PENDING', 'FAILED');

CREATE TABLE IF NOT EXISTS inventory.processed_events (
    event_id VARCHAR(64) PRIMARY KEY,
    tenant_id VARCHAR(64) NOT NULL DEFAULT 'default',
    event_name VARCHAR(150) NOT NULL,
    processed_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

DO $$
DECLARE tbl TEXT;
BEGIN
    FOREACH tbl IN ARRAY ARRAY['inventory.inventory_items','inventory.outbox_events','inventory.processed_events'] LOOP
        EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
        EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
        EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_policy ON %s', tbl);
        EXECUTE format('CREATE POLICY tenant_isolation_policy ON %s USING (tenant_id = current_setting(''app.current_tenant_id'', true) OR current_setting(''app.system_bypass'', true) = ''true'') WITH CHECK (tenant_id = current_setting(''app.current_tenant_id'', true) OR current_setting(''app.system_bypass'', true) = ''true'')', tbl);
    END LOOP;
END $$;
