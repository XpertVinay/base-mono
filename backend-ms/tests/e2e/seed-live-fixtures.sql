-- Opt-in idempotent fixture seed for running tests/e2e in TEST_MODE=live against Docker Compose
-- Includes workflow dummy data across IAM, Organizations, Inventory, Orders, Transactions,
-- Assets, Config, Scheduler, Search, and Audit schemas.
-- Default test password for LOCAL users: WorkflowTest#2026!

BEGIN;

SET LOCAL app.system_bypass = 'true';

INSERT INTO iam.tenants (id, slug, name, is_active)
VALUES
    ('tenant-alpha', 'alpha', 'Alpha Corp', TRUE),
    ('tenant-beta', 'beta', 'Beta Ltd', TRUE)
ON CONFLICT (id) DO NOTHING;

INSERT INTO iam.users (id, tenant_id, email, password_hash, name, role, auth_method, is_active)
VALUES
    ('usr-default-admin', 'default', 'admin@default.internal', '$2a$12$nRUL2ad0O.EHaxlrCITpFu4wXQzI4VWw1TDuVw8sS980H76kWjieK', 'Platform Super Admin', 'ADMIN', 'LOCAL', TRUE),
    ('usr-admin-system', 'tenant-alpha', 'admin@platform.system', '$2a$12$nRUL2ad0O.EHaxlrCITpFu4wXQzI4VWw1TDuVw8sS980H76kWjieK', 'Platform System Admin', 'ADMIN', 'LOCAL', TRUE),
    ('usr-client-1', 'tenant-alpha', 'usr-client-1@alpha.io', '$2a$12$nRUL2ad0O.EHaxlrCITpFu4wXQzI4VWw1TDuVw8sS980H76kWjieK', 'Alpha Client User', 'USER', 'LOCAL', TRUE),
    ('usr-alice-1', 'tenant-alpha', 'alice@alpha.io', '$2a$12$nRUL2ad0O.EHaxlrCITpFu4wXQzI4VWw1TDuVw8sS980H76kWjieK', 'Alice Alpha', 'USER', 'LOCAL', TRUE),
    ('usr-fgp-1', 'tenant-alpha', 'device-user@alpha.io', '$2a$12$nRUL2ad0O.EHaxlrCITpFu4wXQzI4VWw1TDuVw8sS980H76kWjieK', 'Device Bound User', 'USER', 'LOCAL', TRUE),
    ('usr-support-1', 'tenant-alpha', 'support@backoffice.platform', '$2a$12$nRUL2ad0O.EHaxlrCITpFu4wXQzI4VWw1TDuVw8sS980H76kWjieK', 'Backoffice Support', 'SUPPORT', 'LOCAL', TRUE),
    ('usr-orgadmin-1', 'tenant-alpha', 'orgadmin@alpha.io', '$2a$12$nRUL2ad0O.EHaxlrCITpFu4wXQzI4VWw1TDuVw8sS980H76kWjieK', 'Alpha Org Admin', 'ORGANIZATION_ADMIN', 'LOCAL', TRUE),
    ('usr-sec-alice', 'tenant-alpha', 'usr-sec-alice@alpha.io', '$2a$12$nRUL2ad0O.EHaxlrCITpFu4wXQzI4VWw1TDuVw8sS980H76kWjieK', 'Sec Alice', 'USER', 'LOCAL', TRUE),
    ('usr-admin-beta', 'tenant-beta', 'admin@beta.io', '$2a$12$nRUL2ad0O.EHaxlrCITpFu4wXQzI4VWw1TDuVw8sS980H76kWjieK', 'Beta Admin', 'ADMIN', 'LOCAL', TRUE),
    ('usr-bob-2', 'tenant-beta', 'bob@beta.io', '$2a$12$nRUL2ad0O.EHaxlrCITpFu4wXQzI4VWw1TDuVw8sS980H76kWjieK', 'Bob Beta', 'USER', 'LOCAL', TRUE),
    ('usr-sec-bob', 'tenant-beta', 'usr-sec-bob@beta.io', '$2a$12$nRUL2ad0O.EHaxlrCITpFu4wXQzI4VWw1TDuVw8sS980H76kWjieK', 'Sec Bob', 'USER', 'LOCAL', TRUE)
ON CONFLICT (id) DO UPDATE SET
    password_hash = COALESCE(EXCLUDED.password_hash, iam.users.password_hash);

INSERT INTO organizations.organizations (id, slug, name, legal_name, status, tier, industry, contact_email, max_users)
VALUES
    ('tenant-alpha', 'alpha', 'Alpha Corp', 'Alpha Corporation Inc.', 'ACTIVE', 'ENTERPRISE', 'technology', 'admin@platform.system', 500),
    ('tenant-beta', 'beta', 'Beta Ltd', 'Beta Logistics Limited', 'ACTIVE', 'PROFESSIONAL', 'logistics', 'admin@beta.io', 150)
ON CONFLICT (id) DO NOTHING;

INSERT INTO inventory.inventory_items (product_id, tenant_id, sku, name, unit_price, available_quantity, reserved_quantity, total_quantity)
VALUES
    ('prod-comp-1', 'tenant-alpha', 'SKU-COMP-1', 'Compensation Test Product', 100.00, 100, 10, 110),
    ('prod-1', 'tenant-alpha', 'SKU-ALPHA-1', 'Alpha Product 1', 100.00, 100, 0, 100),
    ('prod-restitution-1', 'tenant-alpha', 'SKU-REST-1', 'Restitution Cancellation Item', 149.00, 49, 1, 50),
    ('prod-macbook-pro-16', 'tenant-alpha', 'SKU-MBP-16-M3', 'MacBook Pro 16-inch M3 Max', 3499.00, 18, 2, 20),
    ('prod-alpha-secret', 'tenant-alpha', 'SKU-ALPHA-SEC', 'Alpha Confidential Prototype', 4999.00, 10, 0, 10)
ON CONFLICT (product_id) DO NOTHING;

INSERT INTO orders.orders (id, tenant_id, user_id, status, total_amount, currency)
VALUES
    ('ord-restitution-101', 'tenant-alpha', 'usr-alice-1', 'PAID', 149.00, 'USD'),
    ('ord-checkout-101', 'tenant-alpha', 'usr-alice-1', 'PAID', 3499.00, 'USD'),
    ('ord-alpha-confidential', 'tenant-alpha', 'usr-admin-system', 'PROCESSING', 4999.00, 'USD'),
    ('ord-alpha-1', 'tenant-alpha', 'usr-alice-1', 'PENDING', 100.00, 'USD')
ON CONFLICT (id) DO NOTHING;

INSERT INTO orders.order_items (id, tenant_id, order_id, product_id, product_name, quantity, unit_price, total_price)
VALUES
    ('oi-restitution-101', 'tenant-alpha', 'ord-restitution-101', 'prod-restitution-1', 'Restitution Cancellation Item', 1, 149.00, 149.00),
    ('oi-checkout-101', 'tenant-alpha', 'ord-checkout-101', 'prod-macbook-pro-16', 'MacBook Pro 16-inch M3 Max', 1, 3499.00, 3499.00),
    ('oi-alpha-conf-1', 'tenant-alpha', 'ord-alpha-confidential', 'prod-alpha-secret', 'Alpha Confidential Prototype', 1, 4999.00, 4999.00),
    ('oi-alpha-1', 'tenant-alpha', 'ord-alpha-1', 'prod-comp-1', 'Compensation Test Product', 1, 100.00, 100.00)
ON CONFLICT (id) DO NOTHING;

INSERT INTO asset.assets (id, tenant_id, name, mime_type, size_bytes, storage_path, owner_id)
VALUES
    ('asset-alpha-confidential', 'tenant-alpha', 'alpha-board-deck.pdf', 'application/pdf', 2097152, '/storage/tenant-alpha/restricted/board-deck.pdf', 'usr-admin-system'),
    ('asset-alpha-1', 'tenant-alpha', 'alice-avatar.png', 'image/png', 163840, '/storage/tenant-alpha/avatars/alice.png', 'usr-alice-1')
ON CONFLICT (id) DO NOTHING;

INSERT INTO app_config.settings (key, tenant_id, value, description, is_encrypted)
VALUES
    ('APP_NAME', 'tenant-alpha', 'Alpha Corp Portal', 'Alpha tenant portal title', FALSE),
    ('APP_NAME', 'tenant-beta', 'Beta Logistics Hub', 'Beta tenant portal title', FALSE),
    ('SECRET_ALPHA_TOKEN', 'tenant-alpha', 'enc:v1:alpha-internal-webhook-token-fixture', 'Tenant Alpha isolated secret setting', TRUE)
ON CONFLICT (tenant_id, key) DO NOTHING;

INSERT INTO scheduler.jobs (id, tenant_id, name, cron_expression, status)
VALUES
    ('job-alpha-1', 'tenant-alpha', 'ALPHA_NIGHTLY_RECONCILIATION', '0 2 * * *', 'SCHEDULED')
ON CONFLICT (id) DO NOTHING;

INSERT INTO search.search_index (id, tenant_id, document_type, title, description, metadata)
VALUES
    ('srch-alpha-secret', 'tenant-alpha', 'DOCUMENT', 'AlphaSecretProject Roadmap', 'Confidential Alpha Corp multi-region failover architecture specification', '{"classification":"CONFIDENTIAL"}'::jsonb)
ON CONFLICT (id) DO NOTHING;

COMMIT;
