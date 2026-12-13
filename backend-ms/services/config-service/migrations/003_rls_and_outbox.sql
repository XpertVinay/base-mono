CREATE TABLE IF NOT EXISTS app_config.outbox_events (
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
CREATE INDEX IF NOT EXISTS idx_app_config_outbox_pending ON app_config.outbox_events(status, next_attempt_at, created_at) WHERE status IN ('PENDING', 'FAILED');
CREATE TABLE IF NOT EXISTS app_config.processed_events (
    event_id VARCHAR(64) PRIMARY KEY,
    tenant_id VARCHAR(64) NOT NULL DEFAULT 'default',
    event_name VARCHAR(150) NOT NULL,
    processed_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);
DO $$
DECLARE tbl TEXT;
BEGIN
    FOREACH tbl IN ARRAY ARRAY['app_config.outbox_events','app_config.processed_events'] LOOP
        EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
        EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
        EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_policy ON %s', tbl);
        EXECUTE format('CREATE POLICY tenant_isolation_policy ON %s USING (tenant_id = current_setting(''app.current_tenant_id'', true) OR current_setting(''app.system_bypass'', true) = ''true'') WITH CHECK (tenant_id = current_setting(''app.current_tenant_id'', true) OR current_setting(''app.system_bypass'', true) = ''true'')', tbl);
    END LOOP;
END $$;
ALTER TABLE app_config.settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_config.settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS config_tenant_read_policy ON app_config.settings;
DROP POLICY IF EXISTS config_tenant_write_policy ON app_config.settings;
CREATE POLICY config_tenant_read_policy ON app_config.settings FOR SELECT
  USING (tenant_id = current_setting('app.current_tenant_id', true) OR (tenant_id = 'default' AND is_encrypted = FALSE) OR current_setting('app.system_bypass', true) = 'true');
CREATE POLICY config_tenant_write_policy ON app_config.settings FOR ALL
  USING (tenant_id = current_setting('app.current_tenant_id', true) OR current_setting('app.system_bypass', true) = 'true')
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true) OR current_setting('app.system_bypass', true) = 'true');
