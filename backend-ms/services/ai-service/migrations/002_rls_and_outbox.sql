CREATE TABLE IF NOT EXISTS ai.outbox_events (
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
CREATE INDEX IF NOT EXISTS idx_ai_outbox_pending ON ai.outbox_events(status, next_attempt_at, created_at) WHERE status IN ('PENDING', 'FAILED');
CREATE TABLE IF NOT EXISTS ai.processed_events (
    event_id VARCHAR(64) PRIMARY KEY,
    tenant_id VARCHAR(64) NOT NULL DEFAULT 'default',
    event_name VARCHAR(150) NOT NULL,
    processed_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);
DO $$
DECLARE tbl TEXT;
BEGIN
    FOREACH tbl IN ARRAY ARRAY['ai.mcp_tools','ai.tool_invocations','ai.outbox_events','ai.processed_events'] LOOP
        EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
        EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
        EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_policy ON %s', tbl);
        EXECUTE format('CREATE POLICY tenant_isolation_policy ON %s USING (tenant_id = current_setting(''app.current_tenant_id'', true) OR current_setting(''app.system_bypass'', true) = ''true'') WITH CHECK (tenant_id = current_setting(''app.current_tenant_id'', true) OR current_setting(''app.system_bypass'', true) = ''true'')', tbl);
    END LOOP;
END $$;
ALTER TABLE ai.mcp_providers ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai.mcp_providers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS mcp_providers_read_policy ON ai.mcp_providers;
DROP POLICY IF EXISTS mcp_providers_write_policy ON ai.mcp_providers;
CREATE POLICY mcp_providers_read_policy ON ai.mcp_providers FOR SELECT
  USING (tenant_id = current_setting('app.current_tenant_id', true) OR (is_builtin = TRUE AND tenant_id = 'default') OR current_setting('app.system_bypass', true) = 'true');
CREATE POLICY mcp_providers_write_policy ON ai.mcp_providers FOR ALL
  USING (tenant_id = current_setting('app.current_tenant_id', true) OR current_setting('app.system_bypass', true) = 'true')
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true) OR current_setting('app.system_bypass', true) = 'true');
