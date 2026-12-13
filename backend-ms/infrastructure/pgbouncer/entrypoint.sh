#!/bin/sh
set -eu

PG_HOST="${DB_HOST:-postgres}"
PG_PORT="${DB_PORT:-5432}"
PG_DB="${DB_NAME:-microservices_db}"
PG_PASS="${DB_PASSWORD:-postgres}"
SVC_PASS="${SVC_DB_PASSWORD:-svc_local_dev_password_32chars}"
USERLIST="/etc/pgbouncer/userlist.txt"
CONF="/etc/pgbouncer/pgbouncer.ini"

sed \
  -e "s|host=postgres port=5432 dbname=microservices_db|host=${PG_HOST} port=${PG_PORT} dbname=${PG_DB}|g" \
  -e "s|host=postgres port=5432|host=${PG_HOST} port=${PG_PORT}|g" \
  /etc/pgbouncer/pgbouncer.ini.template > "$CONF"

cat > "$USERLIST" <<EOF
"postgres" "$PG_PASS"
"svc_iam" "$SVC_PASS"
"svc_asset" "$SVC_PASS"
"svc_config" "$SVC_PASS"
"svc_notification" "$SVC_PASS"
"svc_scheduler" "$SVC_PASS"
"svc_orders" "$SVC_PASS"
"svc_transactions" "$SVC_PASS"
"svc_search" "$SVC_PASS"
"svc_inventory" "$SVC_PASS"
"svc_audit" "$SVC_PASS"
"svc_ai" "$SVC_PASS"
"svc_ai_ro" "$SVC_PASS"
"svc_organizations" "$SVC_PASS"
"svc_rbac" "$SVC_PASS"
EOF

chmod 600 "$USERLIST" "$CONF"
exec pgbouncer "$CONF"
