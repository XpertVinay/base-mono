/**
 * scripts/seed-workflow-data.ts
 * Workflow Dummy Data Seeder, JSON Fixture Exporter & Live API Workflow Exerciser
 *
 * Modes:
 *   --sql       (default) Apply scripts/seed-workflow-data.sql to PostgreSQL & verify counts
 *   --verify    Print row counts across all 13 microservice schemas
 *   --json      Print structured workflow dummy data JSON (optional --out <path>)
 *   --via-api   Authenticate via IAM & exercise/seed workflow endpoints on API Gateway
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const requireFromIam = createRequire(path.join(rootDir, 'services/iam-service/package.json'));

export const WORKFLOW_TEST_PASSWORD = 'WorkflowTest#2026!';

export const WORKFLOW_DUMMY_FIXTURES = {
  credentials: {
    password: WORKFLOW_TEST_PASSWORD,
    users: [
      { id: 'usr-default-admin', tenantId: 'default', email: 'admin@default.internal', role: 'ADMIN' },
      { id: 'usr-admin-system', tenantId: 'tenant-alpha', email: 'admin@platform.system', role: 'ADMIN' },
      { id: 'usr-orgadmin-1', tenantId: 'tenant-alpha', email: 'orgadmin@alpha.io', role: 'ORGANIZATION_ADMIN' },
      { id: 'usr-support-1', tenantId: 'tenant-alpha', email: 'support@backoffice.platform', role: 'SUPPORT' },
      { id: 'usr-alice-1', tenantId: 'tenant-alpha', email: 'alice@alpha.io', role: 'USER' },
      { id: 'usr-client-1', tenantId: 'tenant-alpha', email: 'usr-client-1@alpha.io', role: 'USER' },
      { id: 'usr-fgp-1', tenantId: 'tenant-alpha', email: 'device-user@alpha.io', role: 'USER' },
      { id: 'usr-admin-beta', tenantId: 'tenant-beta', email: 'admin@beta.io', role: 'ADMIN' },
      { id: 'usr-bob-2', tenantId: 'tenant-beta', email: 'bob@beta.io', role: 'USER' }
    ]
  },
  tenants: [
    { id: 'default', slug: 'default', name: 'Default Tenant' },
    { id: 'tenant-alpha', slug: 'alpha', name: 'Alpha Corp' },
    { id: 'tenant-beta', slug: 'beta', name: 'Beta Ltd' }
  ],
  workflowPayloads: {
    iamLogin: {
      email: 'alice@alpha.io',
      password: WORKFLOW_TEST_PASSWORD,
      tenantId: 'tenant-alpha'
    },
    createOrder: {
      items: [
        {
          productId: 'prod-keyboard-01',
          productName: 'Enterprise Wireless Keyboard',
          quantity: 2,
          unitPrice: 89.99
        }
      ]
    },
    reserveInventory: {
      productId: 'prod-comp-1',
      quantity: 2,
      orderId: 'ord-alpha-pending-1'
    },
    releaseInventory: {
      productId: 'prod-comp-1',
      quantity: 2,
      orderId: 'ord-alpha-pending-1',
      reason: 'WORKFLOW_COMPENSATION_TEST'
    },
    createTransaction: {
      referenceId: 'ord-alpha-pending-1',
      type: 'PAYMENT',
      amount: 179.98,
      currency: 'USD',
      paymentMethod: 'CARD'
    },
    upsertConfig: {
      key: 'WORKFLOW_TEST_FLAG',
      value: 'ENABLED',
      description: 'Sample workflow feature flag'
    },
    createAsset: {
      name: 'workflow-runbook.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 262144,
      storagePath: '/storage/tenant-alpha/docs/workflow-runbook.pdf'
    },
    sendNotification: {
      recipient: 'alice@alpha.io',
      channel: 'EMAIL',
      subject: 'Workflow Verification Alert',
      body: 'Automated workflow dummy data verification succeeded.'
    },
    createSchedulerJob: {
      name: 'WORKFLOW_VERIFICATION_JOB',
      cronExpression: '0 */6 * * *'
    },
    indexSearchDocument: {
      id: 'srch-workflow-demo-01',
      documentType: 'PRODUCT',
      title: 'Workflow Test Ergonomic Mouse',
      description: 'Dummy indexed item for search workflow verification',
      metadata: { price: 59.99, category: 'electronics' }
    },
    recordAuditLog: {
      action: 'WORKFLOW_DUMMY_DATA_VERIFIED',
      resource: 'workflow',
      resourceId: 'wf-seed-001',
      severity: 'INFO',
      details: { source: 'scripts/seed-workflow-data.ts' }
    }
  }
};

function loadDotEnv(): void {
  const envPath = path.join(rootDir, '.env');
  if (!fs.existsSync(envPath)) return;
  try {
    const dotenv = requireFromIam('dotenv');
    dotenv.config({ path: envPath });
  } catch {
    // Fallback minimal parser if dotenv is unavailable
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx === -1) continue;
      const k = trimmed.slice(0, eqIdx).trim();
      const v = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
      if (!(k in process.env)) process.env[k] = v;
    }
  }
}

async function withPgClient<T>(fn: (client: any) => Promise<T>): Promise<T> {
  const { Client } = requireFromIam('pg');
  const client = new Client({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || '5432'),
    database: process.env.DB_NAME || 'microservices_db',
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres'
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function querySchemaCounts(client: any): Promise<Array<{ table: string; count: number }>> {
  const tables = [
    'iam.tenants',
    'iam.users',
    'iam.oidc_providers',
    'iam.federated_identities',
    'iam.sso_sessions',
    'organizations.organizations',
    'organizations.organization_members',
    'rbac.roles',
    'rbac.permissions',
    'rbac.user_roles',
    'app_config.settings',
    'inventory.inventory_items',
    'orders.orders',
    'orders.order_items',
    'transactions.transactions',
    'asset.assets',
    'notification.notifications',
    'scheduler.jobs',
    'search.search_index',
    'audit.audit_logs',
    'ai.mcp_providers',
    'ai.mcp_tools',
    'ai.tool_invocations'
  ];

  await client.query(`SET app.system_bypass = 'true'`);
  const results: Array<{ table: string; count: number }> = [];
  for (const table of tables) {
    const res = await client.query(`SELECT COUNT(*)::int AS cnt FROM ${table}`);
    results.push({ table, count: res.rows[0]?.cnt ?? 0 });
  }
  return results;
}

async function runSqlSeed(): Promise<void> {
  const sqlPath = path.join(__dirname, 'seed-workflow-data.sql');
  const sql = fs.readFileSync(sqlPath, 'utf8');
  console.log(`[seed-workflow-data] Applying ${path.relative(rootDir, sqlPath)} to PostgreSQL...`);

  const counts = await withPgClient(async (client) => {
    await client.query(sql);
    return querySchemaCounts(client);
  });

  console.log('[seed-workflow-data] Seed complete. Table row counts:');
  for (const row of counts) {
    console.log(`  - ${row.table.padEnd(36)} ${row.count}`);
  }
}

async function runVerify(): Promise<void> {
  const counts = await withPgClient(querySchemaCounts);
  console.log('[seed-workflow-data] Current database row counts:');
  for (const row of counts) {
    console.log(`  - ${row.table.padEnd(36)} ${row.count}`);
  }
}

async function runViaApi(): Promise<void> {
  const gatewayUrl = (process.env.GATEWAY_URL || 'http://127.0.0.1:4000').replace(/\/$/, '');
  console.log(`[seed-workflow-data] Exercising API workflow payloads against ${gatewayUrl}...`);

  const loginRes = await fetch(`${gatewayUrl}/api/v1/iam/login`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-tenant-id': 'tenant-alpha'
    },
    body: JSON.stringify(WORKFLOW_DUMMY_FIXTURES.workflowPayloads.iamLogin)
  });
  const loginJson: any = await loginRes.json().catch(() => ({}));
  if (!loginRes.ok) {
    throw new Error(`IAM login failed (${loginRes.status}): ${JSON.stringify(loginJson)}`);
  }

  const token = loginJson?.data?.accessToken || loginJson?.accessToken;
  if (!token) {
    throw new Error(`No accessToken returned from login: ${JSON.stringify(loginJson)}`);
  }

  const authHeaders = {
    'content-type': 'application/json',
    authorization: `Bearer ${token}`,
    'x-tenant-id': 'tenant-alpha'
  };

  const checks: Array<{ name: string; method: string; path: string; body?: unknown }> = [
    { name: 'Read Tenant Profile', method: 'GET', path: '/api/v1/iam/profile' },
    { name: 'List Inventory', method: 'GET', path: '/api/v1/inventory/prod-comp-1' },
    { name: 'Search Catalog', method: 'GET', path: '/api/v1/search?q=Wireless' },
    { name: 'Create Order', method: 'POST', path: '/api/v1/orders', body: WORKFLOW_DUMMY_FIXTURES.workflowPayloads.createOrder },
    { name: 'Create Asset', method: 'POST', path: '/api/v1/assets', body: WORKFLOW_DUMMY_FIXTURES.workflowPayloads.createAsset },
    { name: 'Send Notification', method: 'POST', path: '/api/v1/notifications', body: WORKFLOW_DUMMY_FIXTURES.workflowPayloads.sendNotification },
    { name: 'Record Audit Log', method: 'POST', path: '/api/v1/audit/logs', body: WORKFLOW_DUMMY_FIXTURES.workflowPayloads.recordAuditLog }
  ];

  for (const step of checks) {
    const res = await fetch(`${gatewayUrl}${step.path}`, {
      method: step.method,
      headers: authHeaders,
      body: step.body ? JSON.stringify(step.body) : undefined
    });
    console.log(`  [${res.status}] ${step.name} (${step.method} ${step.path})`);
  }
}

async function main(): Promise<void> {
  loadDotEnv();
  const args = process.argv.slice(2);

  if (args.includes('--json')) {
    const outIdx = args.indexOf('--out');
    const serialized = JSON.stringify(WORKFLOW_DUMMY_FIXTURES, null, 2);
    if (outIdx !== -1 && args[outIdx + 1]) {
      const target = path.resolve(process.cwd(), args[outIdx + 1]);
      fs.writeFileSync(target, serialized + '\n', 'utf8');
      console.log(`[seed-workflow-data] Wrote dummy fixtures JSON to ${target}`);
    } else {
      console.log(serialized);
    }
    return;
  }

  if (args.includes('--verify')) {
    await runVerify();
    return;
  }

  if (args.includes('--via-api')) {
    await runViaApi();
    return;
  }

  await runSqlSeed();
}

const isDirectExecution = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isDirectExecution) {
  main().catch((err) => {
    console.error('[seed-workflow-data] Error:', err?.message || err);
    process.exit(1);
  });
}
