CREATE TABLE IF NOT EXISTS transactions.outbox_events (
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
CREATE INDEX IF NOT EXISTS idx_transactions_outbox_pending ON transactions.outbox_events(status, next_attempt_at, created_at) WHERE status IN ('PENDING', 'FAILED');

CREATE TABLE IF NOT EXISTS transactions.processed_events (
    event_id VARCHAR(64) PRIMARY KEY,
    tenant_id VARCHAR(64) NOT NULL DEFAULT 'default',
    event_name VARCHAR(150) NOT NULL,
    processed_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

DO $$
DECLARE tbl TEXT;
BEGIN
    FOREACH tbl IN ARRAY ARRAY['transactions.transactions','transactions.outbox_events','transactions.processed_events'] LOOP
        EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
        EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
        EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_policy ON %s', tbl);
        EXECUTE format('CREATE POLICY tenant_isolation_policy ON %s USING (tenant_id = current_setting(''app.current_tenant_id'', true) OR current_setting(''app.system_bypass'', true) = ''true'') WITH CHECK (tenant_id = current_setting(''app.current_tenant_id'', true) OR current_setting(''app.system_bypass'', true) = ''true'')', tbl);
    END LOOP;
END $$;
