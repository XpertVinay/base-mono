CREATE TABLE IF NOT EXISTS rbac.outbox_events (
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
CREATE INDEX IF NOT EXISTS idx_rbac_outbox_pending ON rbac.outbox_events(status, next_attempt_at, created_at) WHERE status IN ('PENDING', 'FAILED');
CREATE TABLE IF NOT EXISTS rbac.processed_events (
    event_id VARCHAR(64) PRIMARY KEY,
    tenant_id VARCHAR(64) NOT NULL DEFAULT 'default',
    event_name VARCHAR(150) NOT NULL,
    processed_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);
DO $$
DECLARE tbl TEXT;
BEGIN
    FOREACH tbl IN ARRAY ARRAY['rbac.user_roles','rbac.outbox_events','rbac.processed_events'] LOOP
        EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
        EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
        EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_policy ON %s', tbl);
        EXECUTE format('CREATE POLICY tenant_isolation_policy ON %s USING (tenant_id = current_setting(''app.current_tenant_id'', true) OR current_setting(''app.system_bypass'', true) = ''true'') WITH CHECK (tenant_id = current_setting(''app.current_tenant_id'', true) OR current_setting(''app.system_bypass'', true) = ''true'')', tbl);
    END LOOP;
END $$;
ALTER TABLE rbac.roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE rbac.roles FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rbac_roles_read_policy ON rbac.roles;
DROP POLICY IF EXISTS rbac_roles_write_policy ON rbac.roles;
CREATE POLICY rbac_roles_read_policy ON rbac.roles FOR SELECT
  USING (tenant_id = current_setting('app.current_tenant_id', true) OR (is_system = TRUE AND tenant_id = 'default') OR current_setting('app.system_bypass', true) = 'true');
CREATE POLICY rbac_roles_write_policy ON rbac.roles FOR ALL
  USING (tenant_id = current_setting('app.current_tenant_id', true) OR current_setting('app.system_bypass', true) = 'true')
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true) OR current_setting('app.system_bypass', true) = 'true');
ALTER TABLE rbac.role_permissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE rbac.role_permissions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rbac_role_perms_read_policy ON rbac.role_permissions;
DROP POLICY IF EXISTS rbac_role_perms_write_policy ON rbac.role_permissions;
CREATE POLICY rbac_role_perms_read_policy ON rbac.role_permissions FOR SELECT
  USING (tenant_id = current_setting('app.current_tenant_id', true) OR EXISTS (SELECT 1 FROM rbac.roles r WHERE r.id = role_id AND r.is_system = TRUE AND r.tenant_id = 'default') OR current_setting('app.system_bypass', true) = 'true');
CREATE POLICY rbac_role_perms_write_policy ON rbac.role_permissions FOR ALL
  USING (tenant_id = current_setting('app.current_tenant_id', true) OR current_setting('app.system_bypass', true) = 'true')
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true) OR current_setting('app.system_bypass', true) = 'true');
