-- ============================================================================
-- Enterprise Microservices Hub — Comprehensive Workflow Dummy Data Seed
-- Idempotent seed covering all 13 microservice schemas for workflow testing:
--   1. IAM (Tenants, Users w/ bcrypt hashes, OIDC Providers, Federated IDs, SSO Sessions)
--   2. Organizations (Organizations & Memberships)
--   3. RBAC (Custom Roles, Role Permissions, User Role Assignments)
--   4. App Config (Tenant-scoped feature flags, gateways, secrets)
--   5. Inventory (Catalog SKUs, pricing, available & reserved stock)
--   6. Orders (PENDING, PAID, PROCESSING, SHIPPED, CANCELLED + Order Items)
--   7. Transactions (STRIPE, PAYPAL, RAZORPAY, MOCK across SUCCESS/PENDING/FAILED)
--   8. Assets (Documents, specs, avatars, confidential tenant files)
--   9. Notifications (EMAIL, SMS, PUSH, WEBHOOK across PENDING/SENT/FAILED)
--  10. Scheduler (Cron jobs across SCHEDULED/RUNNING/COMPLETED/FAILED)
--  11. Search (Full-text indexed products, orders, & docs)
--  12. Audit (Immutable audit trails for security, saga, config, auth events)
--  13. AI / MCP (Built-in & tenant providers, tools, & invocations)
--  14. Outbox & Processed Events (Sample event-driven workflow telemetry)
--
-- Default Local Test Password for all seeded LOCAL users:
--   WorkflowTest#2026!
--   (bcryptjs cost=12 hash: $2a$12$nRUL2ad0O.EHaxlrCITpFu4wXQzI4VWw1TDuVw8sS980H76kWjieK)
-- ============================================================================

BEGIN;

-- Bypass FORCE ROW LEVEL SECURITY during administrative seeding
SET LOCAL app.system_bypass = 'true';

-- ============================================================================
-- 1. IAM: Tenants, Users, OIDC Providers, Federated Identities, SSO Sessions
-- ============================================================================
INSERT INTO iam.tenants (id, slug, name, is_active, config)
VALUES
  (
    'default',
    'default',
    'Default Tenant',
    TRUE,
    '{"allowLocalLogin":true,"allowFederatedLogin":true,"autoProvisionUsers":true,"defaultRole":"USER","allowedEmailDomains":[],"sessionTtlSeconds":3600}'::jsonb
  ),
  (
    'tenant-alpha',
    'alpha',
    'Alpha Corp',
    TRUE,
    '{"allowLocalLogin":true,"allowFederatedLogin":true,"autoProvisionUsers":true,"defaultRole":"USER","allowedEmailDomains":["alpha.io","platform.system","backoffice.platform"],"sessionTtlSeconds":3600}'::jsonb
  ),
  (
    'tenant-beta',
    'beta',
    'Beta Ltd',
    TRUE,
    '{"allowLocalLogin":true,"allowFederatedLogin":true,"autoProvisionUsers":true,"defaultRole":"USER","allowedEmailDomains":["beta.io"],"sessionTtlSeconds":3600}'::jsonb
  )
ON CONFLICT (id) DO UPDATE SET
  name = EXCLUDED.name,
  is_active = EXCLUDED.is_active,
  config = EXCLUDED.config,
  updated_at = CURRENT_TIMESTAMP;

-- Password for all LOCAL users: WorkflowTest#2026!
INSERT INTO iam.users (id, tenant_id, email, password_hash, name, role, auth_method, is_active)
VALUES
  ('usr-default-admin', 'default', 'admin@default.internal', '$2a$12$nRUL2ad0O.EHaxlrCITpFu4wXQzI4VWw1TDuVw8sS980H76kWjieK', 'Platform Super Admin', 'ADMIN', 'LOCAL', TRUE),
  ('usr-admin-system', 'tenant-alpha', 'admin@platform.system', '$2a$12$nRUL2ad0O.EHaxlrCITpFu4wXQzI4VWw1TDuVw8sS980H76kWjieK', 'Alpha System Admin', 'ADMIN', 'LOCAL', TRUE),
  ('usr-orgadmin-1', 'tenant-alpha', 'orgadmin@alpha.io', '$2a$12$nRUL2ad0O.EHaxlrCITpFu4wXQzI4VWw1TDuVw8sS980H76kWjieK', 'Alpha Org Admin', 'ORGANIZATION_ADMIN', 'LOCAL', TRUE),
  ('usr-support-1', 'tenant-alpha', 'support@backoffice.platform', '$2a$12$nRUL2ad0O.EHaxlrCITpFu4wXQzI4VWw1TDuVw8sS980H76kWjieK', 'Backoffice Support', 'SUPPORT', 'LOCAL', TRUE),
  ('usr-alice-1', 'tenant-alpha', 'alice@alpha.io', '$2a$12$nRUL2ad0O.EHaxlrCITpFu4wXQzI4VWw1TDuVw8sS980H76kWjieK', 'Alice Alpha', 'USER', 'LOCAL', TRUE),
  ('usr-client-1', 'tenant-alpha', 'usr-client-1@alpha.io', '$2a$12$nRUL2ad0O.EHaxlrCITpFu4wXQzI4VWw1TDuVw8sS980H76kWjieK', 'Alpha Client User', 'USER', 'LOCAL', TRUE),
  ('usr-fgp-1', 'tenant-alpha', 'device-user@alpha.io', '$2a$12$nRUL2ad0O.EHaxlrCITpFu4wXQzI4VWw1TDuVw8sS980H76kWjieK', 'Device Bound User', 'USER', 'LOCAL', TRUE),
  ('usr-sec-alice', 'tenant-alpha', 'usr-sec-alice@alpha.io', '$2a$12$nRUL2ad0O.EHaxlrCITpFu4wXQzI4VWw1TDuVw8sS980H76kWjieK', 'Sec Alice', 'USER', 'LOCAL', TRUE),
  ('usr-alpha-oidc', 'tenant-alpha', 'sso-alice@alpha.io', NULL, 'Alice Federated SSO', 'USER', 'OIDC', TRUE),
  ('usr-admin-beta', 'tenant-beta', 'admin@beta.io', '$2a$12$nRUL2ad0O.EHaxlrCITpFu4wXQzI4VWw1TDuVw8sS980H76kWjieK', 'Beta Admin', 'ADMIN', 'LOCAL', TRUE),
  ('usr-bob-2', 'tenant-beta', 'bob@beta.io', '$2a$12$nRUL2ad0O.EHaxlrCITpFu4wXQzI4VWw1TDuVw8sS980H76kWjieK', 'Bob Beta', 'USER', 'LOCAL', TRUE),
  ('usr-sec-bob', 'tenant-beta', 'usr-sec-bob@beta.io', '$2a$12$nRUL2ad0O.EHaxlrCITpFu4wXQzI4VWw1TDuVw8sS980H76kWjieK', 'Sec Bob', 'USER', 'LOCAL', TRUE),
  ('usr-beta-disabled', 'tenant-beta', 'inactive@beta.io', '$2a$12$nRUL2ad0O.EHaxlrCITpFu4wXQzI4VWw1TDuVw8sS980H76kWjieK', 'Inactive Beta User', 'USER', 'LOCAL', FALSE)
ON CONFLICT (id) DO UPDATE SET
  password_hash = COALESCE(EXCLUDED.password_hash, iam.users.password_hash),
  name = EXCLUDED.name,
  role = EXCLUDED.role,
  is_active = EXCLUDED.is_active,
  updated_at = CURRENT_TIMESTAMP;

-- OIDC / SAML Providers (System Default + Tenant Approved + Pending Approval Workflow)
INSERT INTO iam.oidc_providers (
  id, tenant_id, slug, provider_type, display_name, issuer_url,
  authorization_endpoint, token_endpoint, userinfo_endpoint, jwks_uri,
  client_id, redirect_uri, scopes, use_pkce, auto_provision,
  allowed_domains, protocol, allowed_redirect_uris, is_system_default,
  inherits_system_config, approval_status, approved_by, approved_at, is_enabled
)
VALUES
  (
    'oidc-sys-google', 'default', 'google-workspace', 'GOOGLE', 'Google Workspace SSO',
    'https://accounts.google.com',
    'https://accounts.google.com/o/oauth2/v2/auth',
    'https://oauth2.googleapis.com/token',
    'https://openidconnect.googleapis.com/v1/userinfo',
    'https://www.googleapis.com/oauth2/v3/certs',
    'platform-google-client-id',
    'http://localhost:3000/auth/oidc/callback',
    'openid profile email', TRUE, TRUE,
    '[]'::jsonb, 'OIDC', '["http://localhost:3000/auth/oidc/callback"]'::jsonb, TRUE,
    FALSE, 'APPROVED', 'usr-default-admin', CURRENT_TIMESTAMP - INTERVAL '14 days', TRUE
  ),
  (
    'oidc-alpha-okta', 'tenant-alpha', 'alpha-okta', 'OKTA', 'Alpha Okta Workforce',
    'https://alpha-corp.okta.com/oauth2/default',
    'https://alpha-corp.okta.com/oauth2/default/v1/authorize',
    'https://alpha-corp.okta.com/oauth2/default/v1/token',
    'https://alpha-corp.okta.com/oauth2/default/v1/userinfo',
    'https://alpha-corp.okta.com/oauth2/default/v1/keys',
    'alpha-okta-client-001',
    'http://localhost:3000/auth/oidc/callback',
    'openid profile email groups', TRUE, TRUE,
    '["alpha.io"]'::jsonb, 'OIDC', '["http://localhost:3000/auth/oidc/callback"]'::jsonb, FALSE,
    FALSE, 'APPROVED', 'usr-admin-system', CURRENT_TIMESTAMP - INTERVAL '7 days', TRUE
  ),
  (
    'oidc-beta-pending', 'tenant-beta', 'beta-azure-ad', 'AZURE_AD', 'Beta Entra ID (Pending Approval)',
    'https://login.microsoftonline.com/beta-tenant-uuid/v2.0',
    'https://login.microsoftonline.com/beta-tenant-uuid/oauth2/v2.0/authorize',
    'https://login.microsoftonline.com/beta-tenant-uuid/oauth2/v2.0/token',
    'https://graph.microsoft.com/oidc/userinfo',
    'https://login.microsoftonline.com/beta-tenant-uuid/discovery/v2.0/keys',
    'beta-entra-client-001',
    'http://localhost:3000/auth/oidc/callback',
    'openid profile email', TRUE, FALSE,
    '["beta.io"]'::jsonb, 'OIDC', '["http://localhost:3000/auth/oidc/callback"]'::jsonb, FALSE,
    FALSE, 'PENDING', NULL, NULL, FALSE
  )
ON CONFLICT (id) DO NOTHING;

INSERT INTO iam.federated_identities (
  id, tenant_id, user_id, provider_id, provider_slug, subject, email, profile, last_login_at
)
VALUES
  (
    'fed-alpha-alice-01', 'tenant-alpha', 'usr-alpha-oidc', 'oidc-alpha-okta', 'alpha-okta',
    'okta-sub-alice-9001', 'sso-alice@alpha.io',
    '{"given_name":"Alice","family_name":"Alpha","department":"Engineering"}'::jsonb,
    CURRENT_TIMESTAMP - INTERVAL '2 hours'
  )
ON CONFLICT (id) DO NOTHING;

INSERT INTO iam.sso_sessions (
  id, tenant_id, tenant_slug, user_id, auth_method, provider_id, provider_slug,
  federated_sub, refresh_token_jti, expires_at, last_activity_at
)
VALUES
  (
    'sso-sess-alpha-alice-1', 'tenant-alpha', 'alpha', 'usr-alice-1', 'LOCAL', NULL, NULL,
    NULL, 'jti-alpha-alice-001', CURRENT_TIMESTAMP + INTERVAL '7 days', CURRENT_TIMESTAMP - INTERVAL '15 minutes'
  ),
  (
    'sso-sess-alpha-oidc-1', 'tenant-alpha', 'alpha', 'usr-alpha-oidc', 'OIDC', 'oidc-alpha-okta', 'alpha-okta',
    'okta-sub-alice-9001', 'jti-alpha-oidc-001', CURRENT_TIMESTAMP + INTERVAL '7 days', CURRENT_TIMESTAMP - INTERVAL '1 hour'
  ),
  (
    'sso-sess-beta-bob-1', 'tenant-beta', 'beta', 'usr-bob-2', 'LOCAL', NULL, NULL,
    NULL, 'jti-beta-bob-001', CURRENT_TIMESTAMP + INTERVAL '7 days', CURRENT_TIMESTAMP - INTERVAL '30 minutes'
  )
ON CONFLICT (id) DO NOTHING;


-- ============================================================================
-- 2. ORGANIZATIONS: Organizations & Memberships
-- ============================================================================
INSERT INTO organizations.organizations (
  id, slug, name, legal_name, status, tier, industry, tax_id,
  contact_email, contact_phone, website, address, max_users
)
VALUES
  (
    'tenant-alpha', 'alpha', 'Alpha Corp', 'Alpha Corporation Inc.', 'ACTIVE', 'ENTERPRISE',
    'technology', 'US-TAX-ALPHA-001', 'admin@platform.system', '+1-415-555-0100',
    'https://alpha.example.io', '{"city":"San Francisco","state":"CA","country":"USA"}'::jsonb, 500
  ),
  (
    'tenant-beta', 'beta', 'Beta Ltd', 'Beta Logistics Limited', 'ACTIVE', 'PROFESSIONAL',
    'logistics', 'UK-VAT-BETA-002', 'admin@beta.io', '+44-20-7946-0958',
    'https://beta.example.io', '{"city":"London","country":"UK"}'::jsonb, 150
  )
ON CONFLICT (id) DO UPDATE SET
  name = EXCLUDED.name,
  status = EXCLUDED.status,
  tier = EXCLUDED.tier,
  updated_at = CURRENT_TIMESTAMP;

INSERT INTO organizations.organization_members (id, organization_id, user_id, email, name, role, status)
VALUES
  ('mem-alpha-admin', 'tenant-alpha', 'usr-admin-system', 'admin@platform.system', 'Alpha System Admin', 'OWNER', 'ACTIVE'),
  ('mem-alpha-orgadmin', 'tenant-alpha', 'usr-orgadmin-1', 'orgadmin@alpha.io', 'Alpha Org Admin', 'ADMIN', 'ACTIVE'),
  ('mem-alpha-support', 'tenant-alpha', 'usr-support-1', 'support@backoffice.platform', 'Backoffice Support', 'ADMIN', 'ACTIVE'),
  ('mem-alpha-alice', 'tenant-alpha', 'usr-alice-1', 'alice@alpha.io', 'Alice Alpha', 'MEMBER', 'ACTIVE'),
  ('mem-alpha-client', 'tenant-alpha', 'usr-client-1', 'usr-client-1@alpha.io', 'Alpha Client User', 'MEMBER', 'ACTIVE'),
  ('mem-beta-admin', 'tenant-beta', 'usr-admin-beta', 'admin@beta.io', 'Beta Admin', 'OWNER', 'ACTIVE'),
  ('mem-beta-bob', 'tenant-beta', 'usr-bob-2', 'bob@beta.io', 'Bob Beta', 'MEMBER', 'ACTIVE')
ON CONFLICT (id) DO NOTHING;


-- ============================================================================
-- 3. RBAC: Custom Tenant Roles, Permissions & User Role Assignments
-- ============================================================================
INSERT INTO rbac.roles (id, tenant_id, name, description, is_system)
VALUES
  ('role_alpha_ops_lead', 'tenant-alpha', 'OPS_WORKFLOW_LEAD', 'Can inspect orders, approve expenses, and view audit logs', FALSE),
  ('role_beta_fulfillment', 'tenant-beta', 'FULFILLMENT_SPECIALIST', 'Manages beta tenant orders and inventory checks', FALSE)
ON CONFLICT (id) DO NOTHING;

INSERT INTO rbac.role_permissions (role_id, permission_id, tenant_id)
SELECT 'role_alpha_ops_lead', id, 'tenant-alpha' FROM rbac.permissions
WHERE name IN ('audit:read', 'orders:read', 'finance:ledger:read', 'finance:expense:approve', 'document:read')
ON CONFLICT DO NOTHING;

INSERT INTO rbac.role_permissions (role_id, permission_id, tenant_id)
SELECT 'role_beta_fulfillment', id, 'tenant-beta' FROM rbac.permissions
WHERE name IN ('orders:read', 'document:read')
ON CONFLICT DO NOTHING;

INSERT INTO rbac.user_roles (id, tenant_id, user_id, role_id, assigned_by)
VALUES
  ('ur-alpha-admin-1', 'tenant-alpha', 'usr-admin-system', 'role_default_admin', 'usr-default-admin'),
  ('ur-alpha-orgadmin-1', 'tenant-alpha', 'usr-orgadmin-1', 'role_default_property_manager', 'usr-admin-system'),
  ('ur-alpha-support-1', 'tenant-alpha', 'usr-support-1', 'role_alpha_ops_lead', 'usr-admin-system'),
  ('ur-alpha-alice-1', 'tenant-alpha', 'usr-alice-1', 'role_default_member', 'usr-admin-system'),
  ('ur-beta-admin-1', 'tenant-beta', 'usr-admin-beta', 'role_default_admin', 'usr-default-admin'),
  ('ur-beta-bob-1', 'tenant-beta', 'usr-bob-2', 'role_beta_fulfillment', 'usr-admin-beta')
ON CONFLICT (id) DO NOTHING;


-- ============================================================================
-- 4. APP CONFIG: Tenant Settings & Payment Gateway Overrides
-- ============================================================================
INSERT INTO app_config.settings (key, tenant_id, value, description, is_encrypted)
VALUES
  ('APP_NAME', 'default', 'Enterprise Multi-Tenant Platform', 'Global display name', FALSE),
  ('APP_NAME', 'tenant-alpha', 'Alpha Corp Portal', 'Alpha tenant portal title', FALSE),
  ('APP_NAME', 'tenant-beta', 'Beta Logistics Hub', 'Beta tenant portal title', FALSE),
  ('ACTIVE_PAYMENT_GATEWAY', 'tenant-alpha', 'STRIPE', 'Primary payment gateway for Alpha Corp', FALSE),
  ('ACTIVE_PAYMENT_GATEWAY', 'tenant-beta', 'RAZORPAY', 'Primary payment gateway for Beta Ltd', FALSE),
  ('CURRENCY', 'tenant-alpha', 'USD', 'Alpha default settlement currency', FALSE),
  ('CURRENCY', 'tenant-beta', 'GBP', 'Beta default settlement currency', FALSE),
  ('MAX_FILE_SIZE', 'tenant-alpha', '26214400', '25MB max upload size for Alpha', FALSE),
  ('WORKFLOW_SAGA_AUTO_COMPENSATE', 'tenant-alpha', 'true', 'Auto-release inventory on payment failure', FALSE),
  ('SECRET_ALPHA_TOKEN', 'tenant-alpha', 'enc:v1:alpha-internal-webhook-token-fixture', 'Tenant Alpha isolated secret setting', TRUE)
ON CONFLICT (tenant_id, key) DO UPDATE SET
  value = EXCLUDED.value,
  description = EXCLUDED.description,
  updated_at = CURRENT_TIMESTAMP;


-- ============================================================================
-- 5. INVENTORY: Multi-Tenant Products, Pricing & Stock States
-- ============================================================================
INSERT INTO inventory.inventory_items (
  product_id, tenant_id, sku, name, unit_price, available_quantity, reserved_quantity, total_quantity
)
VALUES
  -- Alpha Corp Catalog (includes IDs exercised by E2E saga & workflow suites)
  ('prod-comp-1', 'tenant-alpha', 'SKU-COMP-1', 'Compensation Test Product', 100.00, 100, 10, 110),
  ('prod-restitution-1', 'tenant-alpha', 'SKU-REST-1', 'Restitution Cancellation Item', 149.00, 49, 1, 50),
  ('prod-macbook-pro-16', 'tenant-alpha', 'SKU-MBP-16-M3', 'MacBook Pro 16-inch M3 Max', 3499.00, 18, 2, 20),
  ('prod-keyboard-01', 'tenant-alpha', 'SKU-KB-WL-01', 'Enterprise Wireless Keyboard', 89.99, 120, 5, 125),
  ('prod-monitor-4k', 'tenant-alpha', 'SKU-MON-4K-32', 'UltraSharp 32-inch 4K Monitor', 699.00, 35, 3, 38),
  ('prod-low-stock', 'tenant-alpha', 'SKU-LOW-01', 'Limited Hardware Security Key', 55.00, 2, 3, 5),
  ('prod-out-of-stock', 'tenant-alpha', 'SKU-OOS-01', 'Discontinued Legacy Dock', 199.00, 0, 0, 0),
  ('prod-alpha-secret', 'tenant-alpha', 'SKU-ALPHA-SEC', 'Alpha Confidential Prototype', 4999.00, 10, 0, 10),
  -- Beta Ltd Catalog
  ('prod-beta-scanner', 'tenant-beta', 'SKU-BETA-SCN-01', 'Handheld Barcode Scanner Pro', 240.00, 60, 4, 64),
  ('prod-beta-labeler', 'tenant-beta', 'SKU-BETA-LBL-02', 'Thermal Shipping Label Printer', 310.00, 40, 0, 40),
  ('prod-beta-pallet', 'tenant-beta', 'SKU-BETA-PLT-03', 'Smart RFID Pallet Tag (50-pack)', 125.00, 200, 10, 210)
ON CONFLICT (product_id) DO UPDATE SET
  name = EXCLUDED.name,
  unit_price = EXCLUDED.unit_price,
  updated_at = CURRENT_TIMESTAMP;


-- ============================================================================
-- 6. ORDERS & ORDER ITEMS: All Order Lifecycle Workflow States
-- ============================================================================
INSERT INTO orders.orders (id, tenant_id, user_id, status, total_amount, currency, created_at, updated_at)
VALUES
  ('ord-alpha-pending-1', 'tenant-alpha', 'usr-alice-1', 'PENDING', 179.98, 'USD', CURRENT_TIMESTAMP - INTERVAL '2 hours', CURRENT_TIMESTAMP - INTERVAL '2 hours'),
  ('ord-alpha-paid-1', 'tenant-alpha', 'usr-alice-1', 'PAID', 3499.00, 'USD', CURRENT_TIMESTAMP - INTERVAL '1 day', CURRENT_TIMESTAMP - INTERVAL '23 hours'),
  ('ord-checkout-101', 'tenant-alpha', 'usr-alice-1', 'PAID', 3499.00, 'USD', CURRENT_TIMESTAMP - INTERVAL '6 hours', CURRENT_TIMESTAMP - INTERVAL '5 hours'),
  ('ord-alpha-proc-1', 'tenant-alpha', 'usr-client-1', 'PROCESSING', 699.00, 'USD', CURRENT_TIMESTAMP - INTERVAL '2 days', CURRENT_TIMESTAMP - INTERVAL '1 day'),
  ('ord-alpha-shipped-1', 'tenant-alpha', 'usr-alice-1', 'SHIPPED', 189.99, 'USD', CURRENT_TIMESTAMP - INTERVAL '5 days', CURRENT_TIMESTAMP - INTERVAL '3 days'),
  ('ord-restitution-101', 'tenant-alpha', 'usr-alice-1', 'PAID', 149.00, 'USD', CURRENT_TIMESTAMP - INTERVAL '3 hours', CURRENT_TIMESTAMP - INTERVAL '3 hours'),
  ('ord-alpha-cancelled-1', 'tenant-alpha', 'usr-client-1', 'CANCELLED', 110.00, 'USD', CURRENT_TIMESTAMP - INTERVAL '4 days', CURRENT_TIMESTAMP - INTERVAL '4 days'),
  ('ord-alpha-confidential', 'tenant-alpha', 'usr-admin-system', 'PROCESSING', 4999.00, 'USD', CURRENT_TIMESTAMP - INTERVAL '12 hours', CURRENT_TIMESTAMP - INTERVAL '12 hours'),
  ('ord-alpha-1', 'tenant-alpha', 'usr-alice-1', 'PENDING', 100.00, 'USD', CURRENT_TIMESTAMP - INTERVAL '8 hours', CURRENT_TIMESTAMP - INTERVAL '8 hours'),
  ('ord-beta-paid-1', 'tenant-beta', 'usr-bob-2', 'PAID', 480.00, 'GBP', CURRENT_TIMESTAMP - INTERVAL '1 day', CURRENT_TIMESTAMP - INTERVAL '20 hours'),
  ('ord-beta-pending-1', 'tenant-beta', 'usr-bob-2', 'PENDING', 310.00, 'GBP', CURRENT_TIMESTAMP - INTERVAL '4 hours', CURRENT_TIMESTAMP - INTERVAL '4 hours')
ON CONFLICT (id) DO NOTHING;

INSERT INTO orders.order_items (id, tenant_id, order_id, product_id, product_name, quantity, unit_price, total_price)
VALUES
  ('oi-alpha-01', 'tenant-alpha', 'ord-alpha-pending-1', 'prod-keyboard-01', 'Enterprise Wireless Keyboard', 2, 89.99, 179.98),
  ('oi-alpha-02', 'tenant-alpha', 'ord-alpha-paid-1', 'prod-macbook-pro-16', 'MacBook Pro 16-inch M3 Max', 1, 3499.00, 3499.00),
  ('oi-alpha-03', 'tenant-alpha', 'ord-checkout-101', 'prod-macbook-pro-16', 'MacBook Pro 16-inch M3 Max', 1, 3499.00, 3499.00),
  ('oi-alpha-04', 'tenant-alpha', 'ord-alpha-proc-1', 'prod-monitor-4k', 'UltraSharp 32-inch 4K Monitor', 1, 699.00, 699.00),
  ('oi-alpha-05', 'tenant-alpha', 'ord-alpha-shipped-1', 'prod-comp-1', 'Compensation Test Product', 1, 100.00, 100.00),
  ('oi-alpha-06', 'tenant-alpha', 'ord-alpha-shipped-1', 'prod-keyboard-01', 'Enterprise Wireless Keyboard', 1, 89.99, 89.99),
  ('oi-alpha-07', 'tenant-alpha', 'ord-restitution-101', 'prod-restitution-1', 'Restitution Cancellation Item', 1, 149.00, 149.00),
  ('oi-alpha-08', 'tenant-alpha', 'ord-alpha-cancelled-1', 'prod-low-stock', 'Limited Hardware Security Key', 2, 55.00, 110.00),
  ('oi-alpha-09', 'tenant-alpha', 'ord-alpha-confidential', 'prod-alpha-secret', 'Alpha Confidential Prototype', 1, 4999.00, 4999.00),
  ('oi-alpha-10', 'tenant-alpha', 'ord-alpha-1', 'prod-comp-1', 'Compensation Test Product', 1, 100.00, 100.00),
  ('oi-beta-01', 'tenant-beta', 'ord-beta-paid-1', 'prod-beta-scanner', 'Handheld Barcode Scanner Pro', 2, 240.00, 480.00),
  ('oi-beta-02', 'tenant-beta', 'ord-beta-pending-1', 'prod-beta-labeler', 'Thermal Shipping Label Printer', 1, 310.00, 310.00)
ON CONFLICT (id) DO NOTHING;


-- ============================================================================
-- 7. TRANSACTIONS: Multi-Provider Payments, Refunds & Failure States
-- ============================================================================
INSERT INTO transactions.transactions (
  id, tenant_id, reference_id, user_id, type, status, amount, currency,
  payment_method, failure_reason, provider, provider_session_id, provider_transaction_id
)
VALUES
  (
    'txn-alpha-paid-1', 'tenant-alpha', 'ord-alpha-paid-1', 'usr-alice-1', 'PAYMENT', 'SUCCESS',
    3499.00, 'USD', 'CARD', NULL, 'STRIPE', 'cs_test_alpha_paid_001', 'pi_test_alpha_paid_001'
  ),
  (
    'txn-alpha-checkout-1', 'tenant-alpha', 'ord-checkout-101', 'usr-alice-1', 'PAYMENT', 'SUCCESS',
    3499.00, 'USD', 'CARD', NULL, 'STRIPE', 'cs_test_checkout_101', 'pi_test_checkout_101'
  ),
  (
    'txn-alpha-rest-1', 'tenant-alpha', 'ord-restitution-101', 'usr-alice-1', 'PAYMENT', 'SUCCESS',
    149.00, 'USD', 'CARD', NULL, 'STRIPE', 'cs_test_rest_101', 'pi_test_rest_101'
  ),
  (
    'txn-alpha-pending-1', 'tenant-alpha', 'ord-alpha-pending-1', 'usr-alice-1', 'PAYMENT', 'PENDING',
    179.98, 'USD', 'WALLET', NULL, 'PAYPAL', 'pp_order_pending_001', NULL
  ),
  (
    'txn-alpha-failed-1', 'tenant-alpha', 'ord-alpha-cancelled-1', 'usr-client-1', 'PAYMENT', 'FAILED',
    110.00, 'USD', 'CARD', 'insufficient_funds', 'STRIPE', 'cs_test_failed_001', NULL
  ),
  (
    'txn-alpha-refund-1', 'tenant-alpha', 'ord-alpha-cancelled-1', 'usr-client-1', 'REFUND', 'SUCCESS',
    110.00, 'USD', 'CARD', NULL, 'MOCK', 'mock_sess_refund_001', 'mock_txn_refund_001'
  ),
  (
    'txn-beta-paid-1', 'tenant-beta', 'ord-beta-paid-1', 'usr-bob-2', 'PAYMENT', 'SUCCESS',
    480.00, 'GBP', 'UPI', NULL, 'RAZORPAY', 'order_rzp_beta_001', 'pay_rzp_beta_001'
  ),
  (
    'txn-beta-pending-1', 'tenant-beta', 'ord-beta-pending-1', 'usr-bob-2', 'PAYMENT', 'PENDING',
    310.00, 'GBP', 'BANK_TRANSFER', NULL, 'RAZORPAY', 'order_rzp_beta_002', NULL
  )
ON CONFLICT (id) DO NOTHING;


-- ============================================================================
-- 8. ASSETS: Tenant-Scoped Digital Documents & Media Metadata
-- ============================================================================
INSERT INTO asset.assets (id, tenant_id, name, mime_type, size_bytes, storage_path, owner_id)
VALUES
  ('asset-alpha-proposal', 'tenant-alpha', 'project-proposal.pdf', 'application/pdf', 1048576, '/storage/tenant-alpha/docs/project-proposal.pdf', 'usr-alice-1'),
  ('asset-alpha-mbp-spec', 'tenant-alpha', 'macbook-specs.pdf', 'application/pdf', 524288, '/storage/tenant-alpha/catalog/macbook-specs.pdf', 'usr-admin-system'),
  ('asset-alpha-confidential', 'tenant-alpha', 'alpha-board-deck.pdf', 'application/pdf', 2097152, '/storage/tenant-alpha/restricted/board-deck.pdf', 'usr-admin-system'),
  ('asset-alpha-1', 'tenant-alpha', 'alice-avatar.png', 'image/png', 163840, '/storage/tenant-alpha/avatars/alice.png', 'usr-alice-1'),
  ('asset-beta-invoice', 'tenant-beta', 'beta-q4-invoice.pdf', 'application/pdf', 384000, '/storage/tenant-beta/finance/q4-invoice.pdf', 'usr-bob-2'),
  ('asset-beta-manifest', 'tenant-beta', 'warehouse-manifest.csv', 'text/csv', 94208, '/storage/tenant-beta/logistics/manifest.csv', 'usr-admin-beta')
ON CONFLICT (id) DO NOTHING;


-- ============================================================================
-- 9. NOTIFICATIONS: Multi-Channel Workflow Alerts
-- ============================================================================
INSERT INTO notification.notifications (id, tenant_id, recipient, channel, subject, body, status, sent_at)
VALUES
  ('notif-alpha-01', 'tenant-alpha', 'alice@alpha.io', 'EMAIL', 'Order Confirmed: ord-checkout-101', 'Your MacBook Pro 16-inch M3 Max order has been paid and queued for fulfillment.', 'SENT', CURRENT_TIMESTAMP - INTERVAL '5 hours'),
  ('notif-alpha-02', 'tenant-alpha', 'admin@platform.system', 'WEBHOOK', 'Low Stock Threshold Alert', 'SKU-LOW-01 has dropped to 2 available units.', 'SENT', CURRENT_TIMESTAMP - INTERVAL '2 hours'),
  ('notif-alpha-03', 'tenant-alpha', '+14155550199', 'SMS', 'MFA Verification', 'Your one-time verification code is 492817.', 'PENDING', NULL),
  ('notif-alpha-04', 'tenant-alpha', 'usr-client-1@alpha.io', 'PUSH', 'Payment Declined', 'Payment for order ord-alpha-cancelled-1 failed: insufficient_funds.', 'FAILED', NULL),
  ('notif-beta-01', 'tenant-beta', 'bob@beta.io', 'EMAIL', 'Shipment Manifest Ready', 'Beta Ltd order ord-beta-paid-1 payment succeeded via Razorpay.', 'SENT', CURRENT_TIMESTAMP - INTERVAL '19 hours')
ON CONFLICT (id) DO NOTHING;


-- ============================================================================
-- 10. SCHEDULER: Recurring Jobs & Workflow Execution States
-- ============================================================================
INSERT INTO scheduler.jobs (id, tenant_id, name, cron_expression, status, last_run_at, next_run_at)
VALUES
  ('job-heartbeat-1', 'default', 'SYSTEM_HEARTBEAT', '*/5 * * * *', 'SCHEDULED', CURRENT_TIMESTAMP - INTERVAL '5 minutes', CURRENT_TIMESTAMP + INTERVAL '5 minutes'),
  ('job-alpha-1', 'tenant-alpha', 'ALPHA_NIGHTLY_RECONCILIATION', '0 2 * * *', 'SCHEDULED', CURRENT_TIMESTAMP - INTERVAL '1 day', CURRENT_TIMESTAMP + INTERVAL '12 hours'),
  ('job-alpha-outbox', 'tenant-alpha', 'ALPHA_OUTBOX_SWEEPER', '*/2 * * * *', 'COMPLETED', CURRENT_TIMESTAMP - INTERVAL '2 minutes', CURRENT_TIMESTAMP + INTERVAL '2 minutes'),
  ('job-alpha-cleanup', 'tenant-alpha', 'ALPHA_STALE_RESERVATION_RELEASE', '*/15 * * * *', 'FAILED', CURRENT_TIMESTAMP - INTERVAL '15 minutes', CURRENT_TIMESTAMP + INTERVAL '15 minutes'),
  ('job-beta-digest', 'tenant-beta', 'BETA_DAILY_SHIPMENT_DIGEST', '0 8 * * *', 'SCHEDULED', CURRENT_TIMESTAMP - INTERVAL '1 day', CURRENT_TIMESTAMP + INTERVAL '16 hours')
ON CONFLICT (id) DO NOTHING;


-- ============================================================================
-- 11. SEARCH: Full-Text / Trigram Indexed Documents
-- ============================================================================
INSERT INTO search.search_index (id, tenant_id, document_type, title, description, metadata)
VALUES
  ('srch-alpha-kb', 'tenant-alpha', 'PRODUCT', 'Enterprise Wireless Keyboard', 'Ergonomic low-profile mechanical keyboard with multi-device Bluetooth', '{"productId":"prod-keyboard-01","price":89.99,"category":"electronics","sku":"SKU-KB-WL-01"}'::jsonb),
  ('srch-alpha-mbp', 'tenant-alpha', 'PRODUCT', 'MacBook Pro 16-inch M3 Max', 'High performance laptop for machine learning and software engineering', '{"productId":"prod-macbook-pro-16","price":3499.00,"category":"computers","sku":"SKU-MBP-16-M3"}'::jsonb),
  ('srch-alpha-mon', 'tenant-alpha', 'PRODUCT', 'UltraSharp 32-inch 4K Monitor', 'Color-calibrated USB-C hub display for enterprise workstations', '{"productId":"prod-monitor-4k","price":699.00,"category":"displays","sku":"SKU-MON-4K-32"}'::jsonb),
  ('srch-alpha-secret', 'tenant-alpha', 'DOCUMENT', 'AlphaSecretProject Roadmap', 'Confidential Alpha Corp multi-region failover architecture specification', '{"classification":"CONFIDENTIAL","owner":"usr-admin-system"}'::jsonb),
  ('srch-beta-scanner', 'tenant-beta', 'PRODUCT', 'Handheld Barcode Scanner Pro', 'Rugged warehouse 2D QR and barcode scanner with charging cradle', '{"productId":"prod-beta-scanner","price":240.00,"category":"logistics","sku":"SKU-BETA-SCN-01"}'::jsonb),
  ('srch-beta-labeler', 'tenant-beta', 'PRODUCT', 'Thermal Shipping Label Printer', 'High-speed 4x6 direct thermal shipping label printer', '{"productId":"prod-beta-labeler","price":310.00,"category":"logistics","sku":"SKU-BETA-LBL-02"}'::jsonb)
ON CONFLICT (id) DO NOTHING;


-- ============================================================================
-- 12. AUDIT: Immutable Multi-Service Security & Workflow Audit Logs
-- ============================================================================
INSERT INTO audit.audit_logs (
  id, tenant_id, actor_id, actor_email, action, resource, resource_id, severity, details, ip_address, correlation_id, created_at
)
VALUES
  ('aud-alpha-01', 'tenant-alpha', 'usr-admin-system', 'admin@platform.system', 'TENANT_PROVISIONED', 'organization', 'tenant-alpha', 'INFO', '{"tier":"ENTERPRISE","source":"seed"}'::jsonb, '10.0.1.10', 'corr-seed-alpha-001', CURRENT_TIMESTAMP - INTERVAL '7 days'),
  ('aud-alpha-02', 'tenant-alpha', 'usr-alice-1', 'alice@alpha.io', 'ASSET_UPLOAD', 'asset', 'asset-alpha-proposal', 'INFO', '{"filename":"project-proposal.pdf","sizeBytes":1048576}'::jsonb, '192.168.10.25', 'corr-seed-alpha-002', CURRENT_TIMESTAMP - INTERVAL '1 day'),
  ('aud-alpha-03', 'tenant-alpha', 'usr-alice-1', 'alice@alpha.io', 'ORDER_CREATED', 'order', 'ord-checkout-101', 'INFO', '{"totalAmount":3499.00,"currency":"USD"}'::jsonb, '192.168.10.25', 'corr-seed-alpha-003', CURRENT_TIMESTAMP - INTERVAL '6 hours'),
  ('aud-alpha-04', 'tenant-alpha', 'usr-client-1', 'usr-client-1@alpha.io', 'SAGA_COMPENSATION_RELEASE', 'inventory', 'prod-low-stock', 'WARN', '{"orderId":"ord-alpha-cancelled-1","reason":"PAYMENT_FAILED","restoredQuantity":2}'::jsonb, '10.0.2.15', 'corr-seed-alpha-004', CURRENT_TIMESTAMP - INTERVAL '4 days'),
  ('aud-alpha-05', 'tenant-alpha', 'usr-fgp-1', 'device-user@alpha.io', 'DEVICE_FINGERPRINT_MISMATCH', 'iam_session', 'sso-sess-alpha-alice-1', 'CRITICAL', '{"expectedFingerprint":"device-macbook-pro-m3-arm64-v1","observedFingerprint":"device-attacker-kali-linux-v1"}'::jsonb, '203.0.113.42', 'corr-seed-alpha-005', CURRENT_TIMESTAMP - INTERVAL '30 minutes'),
  ('aud-beta-01', 'tenant-beta', 'usr-bob-2', 'bob@beta.io', 'TRANSACTION_COMPLETED', 'transaction', 'txn-beta-paid-1', 'INFO', '{"provider":"RAZORPAY","amount":480.00,"currency":"GBP"}'::jsonb, '198.51.100.14', 'corr-seed-beta-001', CURRENT_TIMESTAMP - INTERVAL '19 hours')
ON CONFLICT (id) DO NOTHING;


-- ============================================================================
-- 13. AI & MCP: Built-in + Tenant Providers, Tools & Invocations
-- ============================================================================
INSERT INTO ai.mcp_providers (
  id, tenant_id, slug, name, category, transport_type, auth_type,
  config, capabilities, is_builtin, is_enabled, health_status, last_synced_at
)
VALUES
  (
    'builtin-comm-default', 'default', 'builtin-communication', 'Platform Multi-Channel Communication MCP',
    'COMMUNICATION', 'INTERNAL', 'NONE',
    '{"channels":["EMAIL","SMS","PUSH","WEBHOOK"],"supportsExternalWebhooks":true}'::jsonb,
    '{"tools":{"listChanged":false}}'::jsonb, TRUE, TRUE, 'HEALTHY', CURRENT_TIMESTAMP
  ),
  (
    'builtin-search-default', 'default', 'builtin-search', 'Platform Federated Search MCP',
    'SEARCH', 'INTERNAL', 'NONE',
    '{"supportsFederatedSearch":true}'::jsonb,
    '{"tools":{"listChanged":false}}'::jsonb, TRUE, TRUE, 'HEALTHY', CURRENT_TIMESTAMP
  ),
  (
    'builtin-intdb-default', 'default', 'builtin-internal-db', 'Platform Internal Read-Only Database MCP',
    'DATABASE', 'INTERNAL', 'NONE',
    '{"readOnly":true,"maxRows":100}'::jsonb,
    '{"tools":{"listChanged":false}}'::jsonb, TRUE, TRUE, 'HEALTHY', CURRENT_TIMESTAMP
  ),
  (
    'mcp-alpha-ops-rest', 'tenant-alpha', 'alpha-ops-webhook', 'Alpha Operations REST MCP',
    'EXTERNAL_API', 'REST_API', 'BEARER',
    '{"baseUrl":"https://ops.alpha.internal/api"}'::jsonb,
    '{"tools":{"listChanged":true}}'::jsonb, FALSE, TRUE, 'HEALTHY', CURRENT_TIMESTAMP - INTERVAL '1 hour'
  )
ON CONFLICT (id) DO NOTHING;

INSERT INTO ai.mcp_tools (
  id, tenant_id, provider_id, provider_slug, tool_name, qualified_name, description, input_schema, is_enabled
)
VALUES
  (
    'tool-alpha-ops-01', 'tenant-alpha', 'mcp-alpha-ops-rest', 'alpha-ops-webhook',
    'dispatch_warehouse_pick', 'alpha-ops-webhook.dispatch_warehouse_pick',
    'Dispatches a paid order to the Alpha warehouse fulfillment queue',
    '{"type":"object","properties":{"orderId":{"type":"string"},"priority":{"type":"string"}},"required":["orderId"]}'::jsonb,
    TRUE
  )
ON CONFLICT (id) DO NOTHING;

INSERT INTO ai.tool_invocations (
  id, tenant_id, actor_id, provider_id, provider_slug, tool_name, category,
  status, arguments_redacted, result_summary, duration_ms, correlation_id
)
VALUES
  (
    'inv-alpha-01', 'tenant-alpha', 'usr-admin-system', 'mcp-alpha-ops-rest', 'alpha-ops-webhook',
    'dispatch_warehouse_pick', 'EXTERNAL_API', 'SUCCESS',
    '{"orderId":"ord-checkout-101","priority":"HIGH"}'::jsonb,
    '{"dispatched":true,"queue":"alpha-west-1"}'::jsonb,
    142, 'corr-ai-alpha-001'
  ),
  (
    'inv-alpha-02', 'tenant-alpha', 'usr-support-1', 'builtin-intdb-default', 'builtin-internal-db',
    'query_orders_summary', 'DATABASE', 'SUCCESS',
    '{"tenantId":"tenant-alpha","status":"PAID"}'::jsonb,
    '{"rowCount":2}'::jsonb,
    38, 'corr-ai-alpha-002'
  )
ON CONFLICT (id) DO NOTHING;


-- ============================================================================
-- 14. OUTBOX & PROCESSED EVENTS: Sample Event-Driven Workflow Telemetry
-- ============================================================================
INSERT INTO orders.outbox_events (
  id, tenant_id, aggregate_id, routing_key, event_name, payload, version, status, attempts, published_at
)
VALUES
  (
    'outbox-ord-checkout-101', 'tenant-alpha', 'ord-checkout-101', 'orders.order_created', 'orders.order_created',
    '{"orderId":"ord-checkout-101","userId":"usr-alice-1","totalAmount":3499.00,"currency":"USD"}'::jsonb,
    1, 'PUBLISHED', 1, CURRENT_TIMESTAMP - INTERVAL '6 hours'
  )
ON CONFLICT (id) DO NOTHING;

INSERT INTO audit.processed_events (event_id, tenant_id, event_name)
VALUES
  ('outbox-ord-checkout-101', 'tenant-alpha', 'orders.order_created')
ON CONFLICT (event_id) DO NOTHING;

COMMIT;
