CREATE TABLE IF NOT EXISTS organizations.outbox_events (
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
CREATE INDEX IF NOT EXISTS idx_organizations_outbox_pending ON organizations.outbox_events(status, next_attempt_at, created_at) WHERE status IN ('PENDING', 'FAILED');
CREATE TABLE IF NOT EXISTS organizations.processed_events (
    event_id VARCHAR(64) PRIMARY KEY,
    tenant_id VARCHAR(64) NOT NULL DEFAULT 'default',
    event_name VARCHAR(150) NOT NULL,
    processed_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);
DO $$
DECLARE tbl TEXT;
BEGIN
    FOREACH tbl IN ARRAY ARRAY['organizations.outbox_events','organizations.processed_events'] LOOP
        EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
        EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
        EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_policy ON %s', tbl);
        EXECUTE format('CREATE POLICY tenant_isolation_policy ON %s USING (tenant_id = current_setting(''app.current_tenant_id'', true) OR current_setting(''app.system_bypass'', true) = ''true'') WITH CHECK (tenant_id = current_setting(''app.current_tenant_id'', true) OR current_setting(''app.system_bypass'', true) = ''true'')', tbl);
    END LOOP;
END $$;
ALTER TABLE organizations.organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE organizations.organizations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_tenant_isolation ON organizations.organizations;
CREATE POLICY org_tenant_isolation ON organizations.organizations
  USING (id = current_setting('app.current_tenant_id', true) OR current_setting('app.current_tenant_id', true) = 'default' OR current_setting('app.system_bypass', true) = 'true')
  WITH CHECK (id = current_setting('app.current_tenant_id', true) OR current_setting('app.current_tenant_id', true) = 'default' OR current_setting('app.system_bypass', true) = 'true');
ALTER TABLE organizations.organization_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE organizations.organization_members FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_members_tenant_isolation ON organizations.organization_members;
CREATE POLICY org_members_tenant_isolation ON organizations.organization_members
  USING (organization_id = current_setting('app.current_tenant_id', true) OR current_setting('app.current_tenant_id', true) = 'default' OR current_setting('app.system_bypass', true) = 'true')
  WITH CHECK (organization_id = current_setting('app.current_tenant_id', true) OR current_setting('app.current_tenant_id', true) = 'default' OR current_setting('app.system_bypass', true) = 'true');
