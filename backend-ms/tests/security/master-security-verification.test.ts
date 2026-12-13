/**
 * tests/security/master-security-verification.test.ts
 * Master Security Verification Test Suite
 *
 * Programmatically and automatedly asserts all 11 core security remediations
 * across Cluster A, Cluster B, and Cluster C microservices.
 */

import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// E2E Harness Imports
import {
  client,
  AuthHelper,
  E2E_CONFIG,
  assertStandardEnvelope,
  assertUnauthorized,
  assertForbidden
} from '../e2e/harness/index.js';

// Domain and Infrastructure Component Imports
import {
  Order,
  validateProductPrice,
  AUTHORITATIVE_CATALOG_PRICES
} from '../../services/order-service/src/domain/entities/order.entity.js';
import {
  TransactionCompletedOrderHandler
} from '../../services/order-service/src/presentation/events/transaction-completed.handler.js';
import {
  StdioMcpTransport
} from '../../services/ai-service/src/infrastructure/mcp/stdio-mcp.transport.js';
import {
  validateHostNotPrivateOrLoopback
} from '../../services/ai-service/src/infrastructure/providers/external-api-mcp.adapter.js';
import {
  InventoryItem
} from '../../services/inventory-service/src/domain/entities/inventory.entity.js';
import {
  Transaction
} from '../../services/transaction-service/src/domain/entities/transaction.entity.js';
import {
  DeleteTransactionUseCase
} from '../../services/transaction-service/src/application/use-cases/backoffice-transaction.use-cases.js';
import {
  redactSensitiveData
} from '../../services/audit-service/src/presentation/http/audit.controller.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const hubRoot = path.resolve(__dirname, '../..');

describe('Master Consolidated Security Verification Suite', () => {
  const adminAlpha = AuthHelper.admin('tenant-alpha');
  const userAlpha = AuthHelper.user('usr-sec-alice', 'tenant-alpha');
  const userBeta = AuthHelper.user('usr-sec-bob', 'tenant-beta');
  const internalSecret = E2E_CONFIG.INTERNAL_SERVICE_SECRET;

  // =========================================================================
  // Assertion 1: External x-internal-secret cannot bypass API Gateway
  // =========================================================================
  describe('1. External x-internal-secret cannot bypass API Gateway', () => {
    test('1.1: Request with x-internal-secret but no JWT token is rejected with 401', async () => {
      const res = await client.get('/api/v1/backoffice/config', {
        headers: {
          'x-internal-secret': internalSecret
        }
      });
      assert.ok([401, 403].includes(res.status), `Expected 401/403, got ${res.status}`);
      assertStandardEnvelope(res);
    });

    test('1.2: Synthetic admin headers with x-internal-secret are stripped at ingress', async () => {
      const res = await client.get('/api/v1/backoffice/orders', {
        headers: {
          'x-internal-secret': internalSecret,
          'x-user-id': 'attacker-system',
          'x-user-role': 'ADMIN',
          'x-tenant-verified': 'true'
        }
      });
      assertUnauthorized(res);
      assertStandardEnvelope(res);
    });

    test('1.3: Forged / tampered token with x-internal-secret is rejected with 401 INVALID_TOKEN', async () => {
      const res = await client.get('/api/v1/iam/profile', {
        headers: {
          authorization: 'Bearer forged.jwt.token.here',
          'x-internal-secret': internalSecret
        }
      });
      assertUnauthorized(res);
      assertStandardEnvelope(res);
    });
  });

  // =========================================================================
  // Assertion 2: Public registration cannot escalate to ADMIN
  // =========================================================================
  describe('2. Public registration cannot escalate to ADMIN', () => {
    test('2.1: Registering with role: ADMIN does not create an administrative user', async () => {
      const email = `attacker-admin-${Date.now()}@evil.corp`;
      const res = await client.post('/api/v1/iam/register', {
        email,
        password: 'Password123!@#',
        name: 'Escalation Attacker',
        role: 'ADMIN'
      });

      // API may succeed by overriding role to USER (201/200) or reject with 400
      if (res.status === 200 || res.status === 201) {
        assert.notStrictEqual(res.data?.role, 'ADMIN', 'Registered user must NOT have ADMIN role');
        assert.strictEqual(res.data?.role || 'USER', 'USER', 'Registered user role must default to USER');
      } else {
        assert.ok([400, 422].includes(res.status), `Expected 400 validation error, got ${res.status}`);
      }
      assertStandardEnvelope(res);
    });

    test('2.2: Registering with role: SUPER_ADMIN does not grant SUPER_ADMIN privileges', async () => {
      const email = `attacker-super-${Date.now()}@evil.corp`;
      const res = await client.post('/api/v1/iam/register', {
        email,
        password: 'Password123!@#',
        name: 'Super Admin Attacker',
        role: 'SUPER_ADMIN'
      });

      if (res.status === 200 || res.status === 201) {
        assert.notStrictEqual(res.data?.role, 'SUPER_ADMIN', 'Registered user must NOT have SUPER_ADMIN role');
      } else {
        assert.ok([400, 422].includes(res.status));
      }
      assertStandardEnvelope(res);
    });
  });

  // =========================================================================
  // Assertion 3: Organization BOLA / IDOR is blocked across tenants
  // =========================================================================
  describe('3. Organization BOLA / IDOR is blocked across tenants', () => {
    const orgBetaId = `org-beta-${Date.now()}`;
    const slugBeta = `beta-enterprise-${Date.now()}`;

    test('3.1: Create organization for Tenant Beta', async () => {
      const res = await client.post(
        '/api/v1/organizations',
        {
          name: 'Beta Enterprise Corp',
          slug: slugBeta,
          status: 'ACTIVE',
          contactEmail: 'admin@beta-corp.com'
        },
        { headers: adminAlpha.headers }
      );
      assert.ok([200, 201].includes(res.status), `Expected 200/201, got ${res.status}`);
      assertStandardEnvelope(res);
    });

    test('3.2: User from Tenant Alpha cannot view Tenant Beta organization (IDOR blocked)', async () => {
      const res = await client.get(`/api/v1/organizations/${slugBeta}`, {
        headers: userAlpha.headers
      });
      // Non-member access must be rejected with 403 Forbidden or 404 Not Found
      assert.ok([403, 404].includes(res.status), `Expected 403 or 404, got ${res.status}`);
    });

    test('3.3: User from Tenant Alpha cannot update Tenant Beta organization', async () => {
      const res = await client.put(
        `/api/v1/organizations/${slugBeta}`,
        { name: 'Hijacked Organization Name' },
        { headers: userAlpha.headers }
      );
      assert.ok([403, 404].includes(res.status), `Expected 403 or 404, got ${res.status}`);
    });

    test('3.4: User from Tenant Alpha cannot add members to Tenant Beta organization', async () => {
      const res = await client.post(
        `/api/v1/organizations/${slugBeta}/members`,
        { userId: 'usr-evil-injected', role: 'ADMIN' },
        { headers: userAlpha.headers }
      );
      assert.ok([403, 404].includes(res.status), `Expected 403 or 404, got ${res.status}`);
    });
  });

  // =========================================================================
  // Assertion 4: AI service blocks dangerous STDIO flags and SSRF calls
  // =========================================================================
  describe('4. AI service blocks STDIO dangerous flags (-e, --eval) and SSRF loopback/cloud-metadata', () => {
    test('4.1: StdioMcpTransport throws on dangerous process arguments (-e, --eval, -c)', async () => {
      const dangerousFlags = ['-e', '--eval', '-c', '-r', '--require', '-p', '--print'];
      for (const flag of dangerousFlags) {
        const transport = new StdioMcpTransport({
          command: 'node',
          args: [flag, 'console.log("hacked")']
        });
        await assert.rejects(
          async () => {
            await transport.connect();
          },
          (err: Error) => {
            assert.ok(
              err.message.includes('forbidden') || err.message.includes('Dangerous argument flag'),
              `Expected error for flag '${flag}', got: ${err.message}`
            );
            return true;
          }
        );
      }
    });

    test('4.2: StdioMcpTransport throws on shell metacharacters and control operators', async () => {
      const maliciousCommands = ['file; rm -rf /', 'arg1 | cat /etc/passwd', 'arg1 && id', '`whoami`', '$(id)'];
      for (const cmd of maliciousCommands) {
        const transport = new StdioMcpTransport({
          command: 'node',
          args: [cmd]
        });
        await assert.rejects(
          async () => {
            await transport.connect();
          },
          (err: Error) => {
            assert.ok(
              err.message.includes('forbidden shell operators') || err.message.includes('forbidden'),
              `Expected shell operator error for '${cmd}', got: ${err.message}`
            );
            return true;
          }
        );
      }
    });

    test('4.3: SSRF validator blocks loopback addresses (127.0.0.1, localhost)', async () => {
      await assert.rejects(
        async () => {
          await validateHostNotPrivateOrLoopback('127.0.0.1');
        },
        /Blocked request to private\/loopback/
      );
    });

    test('4.4: SSRF validator blocks AWS cloud metadata endpoint (169.254.169.254)', async () => {
      await assert.rejects(
        async () => {
          await validateHostNotPrivateOrLoopback('169.254.169.254');
        },
        /Blocked request to private\/loopback/
      );
    });

    test('4.5: SSRF validator blocks RFC 1918 private IP subnets (10.0.0.1, 192.168.1.1)', async () => {
      await assert.rejects(
        async () => {
          await validateHostNotPrivateOrLoopback('10.0.0.1');
        },
        /Blocked request to private\/loopback/
      );
      await assert.rejects(
        async () => {
          await validateHostNotPrivateOrLoopback('192.168.1.1');
        },
        /Blocked request to private\/loopback/
      );
    });

    test('4.6: HTTP endpoint /api/v1/ai/tools/call requires ADMIN role', async () => {
      const res = await client.post(
        '/api/v1/ai/tools/call',
        { toolName: 'test-tool', arguments: {} },
        { headers: userAlpha.headers }
      );
      assertForbidden(res);
      assertStandardEnvelope(res);
    });
  });

  // =========================================================================
  // Assertion 5: Order price tampering is rejected against authoritative catalog
  // =========================================================================
  describe('5. Order price tampering (nominal $0.01) is rejected against authoritative catalog', () => {
    test('5.1: validateProductPrice rejects nominal price tampering (< $0.10)', () => {
      const nominalCheck1 = validateProductPrice('prod-laptop', 0.01);
      assert.strictEqual(nominalCheck1.valid, false, 'Nominal price $0.01 must be invalid');

      const nominalCheck2 = validateProductPrice('prod-laptop', 0.05);
      assert.strictEqual(nominalCheck2.valid, false, 'Nominal price $0.05 must be invalid');
    });

    test('5.2: validateProductPrice rejects mismatch against catalog authoritative price', () => {
      // Catalog price for prod-laptop is 1200
      const mismatchCheck = validateProductPrice('prod-laptop', 100.0);
      assert.strictEqual(mismatchCheck.valid, false, 'Claimed price 100 for 1200 laptop must be invalid');
      assert.strictEqual(mismatchCheck.authoritativePrice, 1200);

      const matchCheck = validateProductPrice('prod-laptop', 1200.0);
      assert.strictEqual(matchCheck.valid, true, 'Authoritative price 1200 must be valid');
    });

    test('5.3: Order.create throws ValidationError when price is tampered', () => {
      assert.throws(
        () => {
          Order.create('usr-alice-1', [
            { productId: 'prod-laptop', productName: 'Laptop', quantity: 1, unitPrice: 0.01 }
          ]);
        },
        (err: any) => {
          assert.strictEqual(err.code, 'VALIDATION_ERROR');
          assert.ok(err.message.includes('Price validation failed'));
          return true;
        }
      );
    });

    test('5.4: POST /api/v1/orders rejects nominal price tampering with HTTP 400', async () => {
      const res = await client.post(
        '/api/v1/orders',
        {
          items: [{ productId: 'prod-laptop', productName: 'Laptop', quantity: 1, unitPrice: 0.01 }]
        },
        { headers: userAlpha.headers }
      );
      assert.strictEqual(res.status, 400, `Expected HTTP 400, got ${res.status}`);
      assertStandardEnvelope(res);
    });
  });

  // =========================================================================
  // Assertion 6: Order payment underpayment cannot mark an order PAID
  // =========================================================================
  describe('6. Order payment underpayment cannot mark an order PAID', () => {
    test('6.1: TransactionCompletedOrderHandler rejects underpaid transaction and preserves PENDING status', async () => {
      const order = Order.create('usr-alice-1', [
        { productId: 'prod-laptop', productName: 'Laptop', quantity: 1, unitPrice: 1200.0 }
      ], 'tenant-alpha');
      assert.strictEqual(order.totalAmount, 1200.0);
      assert.strictEqual(order.status, 'PENDING');

      let updatedOrder: Order | null = null;
      const mockRepo: any = {
        findById: async (id: string, tid?: string) => order,
        update: async (o: Order) => { updatedOrder = o; }
      };

      const handler = new TransactionCompletedOrderHandler(mockRepo);

      // Underpayment event: only $10.00 delivered for $1200 order
      await handler.handle({
        eventId: 'evt-underpay-1',
        eventName: 'transactions.transaction_completed',
        timestamp: new Date().toISOString(),
        tenantId: 'tenant-alpha',
        payload: {
          transactionId: 'tx-1',
          referenceId: order.id,
          status: 'SUCCESS',
          amount: 10.0,
          currency: 'USD',
          tenantId: 'tenant-alpha'
        }
      });

      assert.strictEqual(order.status, 'PENDING', 'Order status must remain PENDING upon underpayment');
      assert.strictEqual(updatedOrder, null, 'Repository update must not be invoked for underpayment');
    });

    test('6.2: TransactionCompletedOrderHandler rejects payment currency mismatch', async () => {
      const order = Order.create('usr-alice-1', [
        { productId: 'prod-laptop', productName: 'Laptop', quantity: 1, unitPrice: 1200.0 }
      ], 'tenant-alpha');

      let updatedOrder: Order | null = null;
      const mockRepo: any = {
        findById: async () => order,
        update: async (o: Order) => { updatedOrder = o; }
      };

      const handler = new TransactionCompletedOrderHandler(mockRepo);
      await handler.handle({
        eventId: 'evt-curr-1',
        eventName: 'transactions.transaction_completed',
        timestamp: new Date().toISOString(),
        tenantId: 'tenant-alpha',
        payload: {
          transactionId: 'tx-2',
          referenceId: order.id,
          status: 'SUCCESS',
          amount: 1200.0,
          currency: 'EUR', // Mismatched currency
          tenantId: 'tenant-alpha'
        }
      });

      assert.strictEqual(order.status, 'PENDING');
      assert.strictEqual(updatedOrder, null);
    });

    test('6.3: Order.markPaid throws ConflictError if order is not PENDING', () => {
      const order = Order.create('usr-alice-1', [
        { productId: 'prod-laptop', productName: 'Laptop', quantity: 1, unitPrice: 1200.0 }
      ]);
      order.cancel('Customer request');
      assert.strictEqual(order.status, 'CANCELLED');

      assert.throws(
        () => {
          order.markPaid();
        },
        (err: any) => {
          assert.strictEqual(err.code, 'CONFLICT');
          return true;
        }
      );
    });
  });

  // =========================================================================
  // Assertion 7: Inventory atomic release cannot inflate available quantity
  // =========================================================================
  describe('7. Inventory atomic release cannot inflate available quantity beyond reserved stock', () => {
    test('7.1: InventoryItem.release with 0 reserved stock does not inflate available stock', () => {
      const item = InventoryItem.create('prod-safe-1', {
        sku: 'SKU-SAFE-1',
        availableQuantity: 10,
        reservedQuantity: 0,
        totalQuantity: 10
      });

      // Attempt to release 1,000 units on 0 reserved stock
      item.release(1000);

      assert.strictEqual(item.availableQuantity, 10, 'Available stock must remain 10');
      assert.strictEqual(item.reservedQuantity, 0, 'Reserved stock must remain 0');
      assert.strictEqual(item.availableQuantity + item.reservedQuantity, item.totalQuantity, 'Invariant must hold');
    });

    test('7.2: InventoryItem.release releases at most the currently reserved stock', () => {
      const item = InventoryItem.create('prod-safe-2', {
        sku: 'SKU-SAFE-2',
        availableQuantity: 5,
        reservedQuantity: 5,
        totalQuantity: 10
      });

      // Request release of 20 units when only 5 are reserved
      item.release(20);

      assert.strictEqual(item.availableQuantity, 10, 'Available stock must become 5 + 5 = 10');
      assert.strictEqual(item.reservedQuantity, 0, 'Reserved stock must be 0');
      assert.strictEqual(item.availableQuantity + item.reservedQuantity, item.totalQuantity, 'Invariant must hold');
    });

    test('7.3: PostgresInventoryRepository atomic release SQL enforces LEAST and WHERE reserved_quantity > 0', () => {
      const repoFile = fs.readFileSync(
        path.resolve(hubRoot, 'services/inventory-service/src/infrastructure/persistence/postgres-inventory.repository.ts'),
        'utf8'
      );
      assert.ok(
        repoFile.includes('LEAST(reserved_quantity'),
        'Repository must clamp addition using LEAST(reserved_quantity, $2)'
      );
      assert.ok(
        repoFile.includes('WHERE id = $1 AND reserved_quantity > 0') || repoFile.includes('reserved_quantity > 0'),
        'Repository must enforce reserved_quantity > 0 in release WHERE clause'
      );
    });
  });

  // =========================================================================
  // Assertion 8: Completed financial transactions cannot be hard deleted
  // =========================================================================
  describe('8. Completed financial transactions cannot be hard deleted', () => {
    test('8.1: DeleteTransactionUseCase fails for completed SUCCESS transactions', async () => {
      const completedTxn = Transaction.reconstitute({
        id: 'tx-success-100',
        tenantId: 'tenant-alpha',
        referenceId: 'ref-100',
        userId: 'usr-1',
        type: 'PAYMENT',
        amount: 250.0,
        currency: 'USD',
        status: 'SUCCESS',
        provider: 'STRIPE',
        createdAt: new Date(),
        updatedAt: new Date()
      });

      let deleteCalled = false;
      const mockRepo: any = {
        findById: async () => completedTxn,
        delete: async () => {
          deleteCalled = true;
          return true;
        }
      };

      const useCase = new DeleteTransactionUseCase(mockRepo);
      const result = await useCase.execute({ id: 'tx-success-100', tenantId: 'tenant-alpha' });

      assert.strictEqual(result.isFailure, true);
      assert.ok(result.getError().includes('Cannot delete completed financial transaction'));
      assert.strictEqual(deleteCalled, false, 'Repository delete must never be invoked for SUCCESS transactions');
    });

    test('8.2: PostgresTransactionRepository delete query enforces status != SUCCESS', () => {
      const repoFile = fs.readFileSync(
        path.resolve(hubRoot, 'services/transaction-service/src/infrastructure/persistence/postgres-transaction.repository.ts'),
        'utf8'
      );
      assert.ok(
        repoFile.includes("status != 'SUCCESS'") || repoFile.includes('status != $'),
        "Transaction repository must enforce status != 'SUCCESS' in DELETE statement"
      );
    });
  });

  // =========================================================================
  // Assertion 9: Search endpoint requires auth and prevents cross-tenant leaks
  // =========================================================================
  describe('9. Search endpoint requires authentication and does not leak cross-tenant user PII', () => {
    test('9.1: Unauthenticated GET /api/v1/search is rejected with 401 UNAUTHORIZED', async () => {
      const res = await client.get('/api/v1/search?q=test');
      assertUnauthorized(res);
      assertStandardEnvelope(res);
    });

    test('9.2: PostgresSearchRepository search queries strictly filter by tenant without default leakage', () => {
      const repoFile = fs.readFileSync(
        path.resolve(hubRoot, 'services/search-service/src/infrastructure/persistence/postgres-search.repository.ts'),
        'utf8'
      );
      assert.ok(
        !repoFile.includes("OR tenant_id = 'default'"),
        "search-service repository must NOT contain 'OR tenant_id = default'"
      );
      assert.ok(
        repoFile.includes('tenant_id = $2') || repoFile.includes('tenant_id = $1'),
        'search-service repository must strictly filter by calling tenant ID'
      );
    });

    test('9.3: Authenticated search query escapes SQL wildcards (% and _)', () => {
      const repoFile = fs.readFileSync(
        path.resolve(hubRoot, 'services/search-service/src/infrastructure/persistence/postgres-search.repository.ts'),
        'utf8'
      );
      assert.ok(
        repoFile.includes('.replace(/[%_\\') || repoFile.includes('escapedQuery'),
        'search-service repository must escape % and _ in ILIKE queries'
      );
    });
  });

  // =========================================================================
  // Assertion 10: Audit logs cannot be deleted and unauthenticated injection blocked
  // =========================================================================
  describe('10. Audit logs cannot be deleted (405) and unauthenticated injection is blocked', () => {
    test('10.1: DELETE /api/v1/audit/logs/:id returns HTTP 405 Method Not Allowed', async () => {
      const res = await client.delete('/api/v1/audit/logs/log-test-1', {
        headers: adminAlpha.headers
      });
      assert.strictEqual(res.status, 405, `Expected HTTP 405, got ${res.status}`);
      assertStandardEnvelope(res);
    });

    test('10.2: DELETE /api/v1/backoffice/audit/logs/:id returns HTTP 405 Method Not Allowed', async () => {
      const res = await client.delete('/api/v1/backoffice/audit/logs/log-test-2', {
        headers: adminAlpha.headers
      });
      assert.strictEqual(res.status, 405, `Expected HTTP 405, got ${res.status}`);
      assertStandardEnvelope(res);
    });

    test('10.3: Unauthenticated POST /api/v1/audit/logs is rejected with 401', async () => {
      const res = await client.post('/api/v1/audit/logs', {
        action: 'FORGED_AUDIT_ACTION',
        actorId: 'attacker',
        resource: 'AuditSystem'
      });
      assertUnauthorized(res);
      assertStandardEnvelope(res);
    });

    test('10.4: redactSensitiveData recursively replaces sensitive keys with [REDACTED]', () => {
      const sensitivePayload = {
        username: 'alice',
        password: 'SuperSecretPassword123!',
        token: 'eyJhbGciOi...',
        apiKey: 'sk-live-998877665544332211',
        secret: 'my-internal-secret',
        creditCard: '4111-2222-3333-4444',
        nested: {
          authorization: 'Bearer secret-bearer-token',
          safeField: 'visible-value'
        }
      };

      const redacted = redactSensitiveData(sensitivePayload);
      assert.strictEqual(redacted.password, '[REDACTED]');
      assert.strictEqual(redacted.token, '[REDACTED]');
      assert.strictEqual(redacted.apiKey, '[REDACTED]');
      assert.strictEqual(redacted.secret, '[REDACTED]');
      assert.strictEqual(redacted.creditCard, '[REDACTED]');
      assert.strictEqual(redacted.nested.authorization, '[REDACTED]');
      assert.strictEqual(redacted.nested.safeField, 'visible-value');
      assert.strictEqual(redacted.username, 'alice');
    });
  });

  // =========================================================================
  // Assertion 11: Cross-tenant isolation without "OR tenant_id = 'default'"
  // =========================================================================
  describe('11. Cross-tenant queries without "OR tenant_id = \'default\'" guarantee tenant isolation', () => {
    test('11.1: Verify search-service repository eliminates default tenant leak', () => {
      const content = fs.readFileSync(
        path.resolve(hubRoot, 'services/search-service/src/infrastructure/persistence/postgres-search.repository.ts'),
        'utf8'
      );
      assert.ok(!content.includes("OR tenant_id = 'default'"));
    });

    test('11.2: Verify audit-service repository eliminates default tenant leak', () => {
      const content = fs.readFileSync(
        path.resolve(hubRoot, 'services/audit-service/src/infrastructure/persistence/postgres-audit.repository.ts'),
        'utf8'
      );
      assert.ok(!content.includes("OR tenant_id = 'default'"));
    });

    test('11.3: Verify scheduler-service repository eliminates default tenant leak', () => {
      const content = fs.readFileSync(
        path.resolve(hubRoot, 'services/scheduler-service/src/infrastructure/persistence/postgres-scheduler.repository.ts'),
        'utf8'
      );
      assert.ok(!content.includes("OR tenant_id = 'default'"));
    });

    test('11.4: Verify inventory-service repository eliminates default tenant leak', () => {
      const content = fs.readFileSync(
        path.resolve(hubRoot, 'services/inventory-service/src/infrastructure/persistence/postgres-inventory.repository.ts'),
        'utf8'
      );
      assert.ok(!content.includes("OR tenant_id = 'default'"));
    });

    test('11.5: Verify transaction-service repository eliminates default tenant leak', () => {
      const content = fs.readFileSync(
        path.resolve(hubRoot, 'services/transaction-service/src/infrastructure/persistence/postgres-transaction.repository.ts'),
        'utf8'
      );
      assert.ok(!content.includes("OR tenant_id = 'default'"));
    });

    test('11.6: Verify asset-service repository eliminates default tenant leak', () => {
      const content = fs.readFileSync(
        path.resolve(hubRoot, 'services/asset-service/src/infrastructure/persistence/postgres-asset.repository.ts'),
        'utf8'
      );
      assert.ok(!content.includes("OR tenant_id = 'default'"));
    });
  });
});
