#!/bin/sh
set -eu

export PGHOST="${DB_HOST:-postgres}"
export PGPORT="${DB_PORT:-5432}"
export PGDATABASE="${DB_NAME:-microservices_db}"
export PGUSER="${DB_USER:-postgres}"
export PGPASSWORD="${DB_PASSWORD:-postgres}"

echo "[db-migrator] Waiting for PostgreSQL at ${PGHOST}:${PGPORT}/${PGDATABASE}..."
until pg_isready -h "$PGHOST" -p "$PGPORT" -U "$PGUSER" -d "$PGDATABASE" >/dev/null 2>&1; do
  sleep 1
done

echo "[db-migrator] Ensuring baseline init-db.sql state..."
psql -v ON_ERROR_STOP=1 -f /migrations-root/init-db.sql >/dev/null

# Optional password override if SVC_DB_PASSWORD differs from init-db.sql default
if [ -n "${SVC_DB_PASSWORD:-}" ]; then
  psql -v ON_ERROR_STOP=1 <<SQL >/dev/null
DO \$\$
DECLARE
    r TEXT;
    roles TEXT[] := ARRAY[
        'svc_iam', 'svc_asset', 'svc_config', 'svc_notification', 'svc_scheduler',
        'svc_orders', 'svc_transactions', 'svc_search', 'svc_inventory', 'svc_audit',
        'svc_ai', 'svc_ai_ro', 'svc_organizations', 'svc_rbac'
    ];
BEGIN
    FOREACH r IN ARRAY roles LOOP
        EXECUTE format('ALTER ROLE %I WITH PASSWORD %L', r, '${SVC_DB_PASSWORD}');
    END LOOP;
END \$\$;
SQL
fi

apply_service_migrations() {
  svc="$1"
  schema="$2"
  svc_role="$3"
  mig_dir="/migrations-services/${svc}/migrations"
  [ -d "$mig_dir" ] || return 0

  psql -v ON_ERROR_STOP=1 <<SQL >/dev/null
CREATE SCHEMA IF NOT EXISTS "${schema}";
CREATE TABLE IF NOT EXISTS "${schema}".schema_migrations (
  filename VARCHAR(255) PRIMARY KEY,
  checksum VARCHAR(64) NOT NULL,
  applied_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);
SQL

  for file in $(ls "$mig_dir"/*.sql 2>/dev/null | sort); do
    fname="$(basename "$file")"
    checksum="$(sha256sum "$file" | awk '{print $1}')"
    existing="$(psql -At -c "SELECT checksum FROM \"${schema}\".schema_migrations WHERE filename = '${fname}'" 2>/dev/null || true)"
    if [ "$existing" = "$checksum" ]; then
      continue
    fi
    if [ -n "$existing" ] && [ "$existing" != "$checksum" ]; then
      echo "[db-migrator] WARNING: checksum changed for ${svc}/${fname}; re-applying idempotent migration."
    fi
    echo "[db-migrator] Applying ${svc}/${fname} (schema=${schema})..."
    psql -v ON_ERROR_STOP=1 -f "$file" >/dev/null
    psql -v ON_ERROR_STOP=1 -c "INSERT INTO \"${schema}\".schema_migrations (filename, checksum) VALUES ('${fname}', '${checksum}') ON CONFLICT (filename) DO UPDATE SET checksum = EXCLUDED.checksum, applied_at = CURRENT_TIMESTAMP;" >/dev/null
  done

  psql -v ON_ERROR_STOP=1 <<SQL >/dev/null
GRANT USAGE ON SCHEMA "${schema}" TO "${svc_role}";
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "${schema}" TO "${svc_role}";
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA "${schema}" TO "${svc_role}";
SQL
}

apply_service_migrations "iam-service" "iam" "svc_iam"
apply_service_migrations "asset-service" "asset" "svc_asset"
apply_service_migrations "config-service" "app_config" "svc_config"
apply_service_migrations "notification-service" "notification" "svc_notification"
apply_service_migrations "scheduler-service" "scheduler" "svc_scheduler"
apply_service_migrations "order-service" "orders" "svc_orders"
apply_service_migrations "transaction-service" "transactions" "svc_transactions"
apply_service_migrations "search-service" "search" "svc_search"
apply_service_migrations "inventory-service" "inventory" "svc_inventory"
apply_service_migrations "audit-service" "audit" "svc_audit"
apply_service_migrations "ai-service" "ai" "svc_ai"
apply_service_migrations "organization-service" "organizations" "svc_organizations"
apply_service_migrations "rbac-service" "rbac" "svc_rbac"

# Refresh read-only AI MCP grants across all non-sensitive domain schemas after migrations
psql -v ON_ERROR_STOP=1 <<SQL >/dev/null
GRANT USAGE ON SCHEMA orders, inventory, transactions, search, notification, asset, audit, app_config, scheduler, ai TO svc_ai_ro;
GRANT SELECT ON ALL TABLES IN SCHEMA orders, inventory, transactions, search, notification, asset, audit, app_config, scheduler, ai TO svc_ai_ro;
ALTER DATABASE "${PGDATABASE}" SET statement_timeout = '15000';
SQL

echo "[db-migrator] All database schemas and migrations are up to date."
