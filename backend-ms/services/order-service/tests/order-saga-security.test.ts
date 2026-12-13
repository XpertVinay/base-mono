import { test } from 'node:test';
import assert from 'node:assert';
import { Order } from '../src/domain/entities/order.entity.js';
import { IOrderRepository } from '../src/domain/repositories/order-repository.interface.js';
import { CreateOrderUseCase, GetOrderByIdQuery, CancelOrderUseCase } from '../src/application/commands/order.commands.js';

class MockOrderRepository implements IOrderRepository {
  public orders = new Map<string, Order>();

  async findById(id: string, tenantId?: string): Promise<Order | null> {
    const o = this.orders.get(id) || null;
    if (!o) return null;
    if (tenantId && o.tenantId !== tenantId && o.tenantId !== 'default') return null;
    return o;
  }

  async findByUserId(userId: string, tenantId?: string): Promise<Order[]> {
    return Array.from(this.orders.values()).filter(
      o => o.userId === userId && (!tenantId || o.tenantId === tenantId)
    );
  }

  async save(order: Order): Promise<void> {
    this.orders.set(order.id, order);
  }

  async update(order: Order): Promise<void> {
    this.orders.set(order.id, order);
  }
}

test('Order Service: Distributed Saga compensation on stock reservation failure', async () => {
  const repo = new MockOrderRepository();
  const releasedItems: Array<{ productId: string; quantity: number }> = [];

  const mockInventoryClient: any = {
    checkStock: async () => true,
    reserveStock: async (productId: string) => {
      // Simulate item-1 succeeds, item-2 fails
      if (productId === 'prod-out-of-stock') return false;
      return true;
    },
    releaseStock: async (productId: string, quantity: number) => {
      releasedItems.push({ productId, quantity });
    }
  };

  const createUseCase = new CreateOrderUseCase(repo, mockInventoryClient);

  const res = await createUseCase.execute({
    userId: 'user-1',
    tenantId: 'tenant-omega',
    items: [
      { productId: 'prod-in-stock', productName: 'Item A', quantity: 2, unitPrice: 100 },
      { productId: 'prod-out-of-stock', productName: 'Item B', quantity: 1, unitPrice: 200 }
    ]
  });

  // 1. Order creation must fail
  assert.strictEqual(res.isFailure, true);
  assert.match(res.getError(), /Stock reservation failed/);

  // 2. Previously reserved item A must be compensated (released)
  assert.strictEqual(releasedItems.length, 1);
  assert.strictEqual(releasedItems[0].productId, 'prod-in-stock');
  assert.strictEqual(releasedItems[0].quantity, 2);

  // 3. Saved order status must be CANCELLED in DB
  const orders = Array.from(repo.orders.values());
  assert.strictEqual(orders.length, 1);
  assert.strictEqual(orders[0].status, 'CANCELLED');
});

test('Order Service: Strict tenant isolation and IDOR access control', async () => {
  const repo = new MockOrderRepository();
  const order = Order.create(
    'user-alice',
    [{ productId: 'p1', productName: 'Gadget', quantity: 1, unitPrice: 50 }],
    'USD',
    'ord-123',
    'tenant-corp'
  );
  await repo.save(order);

  const query = new GetOrderByIdQuery(repo);

  // 1. Legitimate owner Alice in tenant-corp succeeds
  const aliceRes = await query.execute({
    orderId: 'ord-123',
    userId: 'user-alice',
    role: 'USER',
    tenantId: 'tenant-corp'
  });
  assert.strictEqual(aliceRes.isSuccess, true);

  // 2. Attacker Bob in same tenant tries to access Alice's order -> FORBIDDEN
  const bobRes = await query.execute({
    orderId: 'ord-123',
    userId: 'user-bob',
    role: 'USER',
    tenantId: 'tenant-corp'
  });
  assert.strictEqual(bobRes.isFailure, true);
  assert.strictEqual(bobRes.getError(), 'Forbidden: You do not own this order');

  // 3. Cross-tenant access attempt -> BLOCKED
  const crossRes = await query.execute({
    orderId: 'ord-123',
    userId: 'user-alice',
    role: 'USER',
    tenantId: 'tenant-other'
  });
  assert.strictEqual(crossRes.isFailure, true);
});

test('Order Service (VULN-04): Prevents client-side price tampering and nominal pricing', async () => {
  // 1. Attempting $0.01 for expensive item prod-laptop ($1200 authoritative) must fail
  assert.throws(() => {
    Order.create(
      'user-hacker',
      [{ productId: 'prod-laptop', productName: 'MacBook Pro', quantity: 1, unitPrice: 0.01 }],
      'USD',
      'ord-hacked-1',
      'tenant-corp'
    );
  }, /Price validation failed for product 'prod-laptop'/);

  // 2. Attempting price tampering for catalog product prod-1 (100 authoritative, declared 5)
  assert.throws(() => {
    Order.create(
      'user-hacker',
      [{ productId: 'prod-1', productName: 'Item One', quantity: 1, unitPrice: 5 }],
      'USD',
      'ord-hacked-2',
      'tenant-corp'
    );
  }, /Price validation failed for product 'prod-1'/);
});

test('Order Service (VULN-05): Underpayment, currency mismatch, and invalid order state guards', async () => {
  const { TransactionCompletedOrderHandler } = await import('../src/presentation/events/transaction-completed.handler.js');
  const repo = new MockOrderRepository();
  const handler = new TransactionCompletedOrderHandler(repo);

  const order = Order.create(
    'user-alice',
    [{ productId: 'prod-1', productName: 'Item One', quantity: 2, unitPrice: 100 }],
    'USD',
    'ord-payment-test',
    'tenant-corp'
  );
  // totalAmount is 200 USD
  await repo.save(order);

  // 1. Underpayment: Payment of 0.01 for a 200 USD order must NOT mark order as PAID
  await handler.handle({
    id: 'evt-underpay',
    eventName: 'transactions.transaction_completed',
    occurredAt: new Date().toISOString(),
    tenantId: 'tenant-corp',
    payload: {
      transactionId: 'txn-underpay',
      referenceId: 'ord-payment-test',
      status: 'SUCCESS',
      amount: 0.01,
      currency: 'USD'
    }
  });

  const orderAfterUnderpay = await repo.findById('ord-payment-test', 'tenant-corp');
  assert.strictEqual(orderAfterUnderpay?.status, 'PENDING');

  // 2. Currency mismatch: 200 EUR for 200 USD order must NOT mark order as PAID
  await handler.handle({
    id: 'evt-currency-mismatch',
    eventName: 'transactions.transaction_completed',
    occurredAt: new Date().toISOString(),
    tenantId: 'tenant-corp',
    payload: {
      transactionId: 'txn-eur',
      referenceId: 'ord-payment-test',
      status: 'SUCCESS',
      amount: 200,
      currency: 'EUR'
    }
  });

  const orderAfterEur = await repo.findById('ord-payment-test', 'tenant-corp');
  assert.strictEqual(orderAfterEur?.status, 'PENDING');

  // 3. Status guard: Cancelled order cannot be revived to PAID by payment event
  order.cancel('User requested cancellation');
  await repo.update(order);

  await handler.handle({
    id: 'evt-cancelled-pay',
    eventName: 'transactions.transaction_completed',
    occurredAt: new Date().toISOString(),
    tenantId: 'tenant-corp',
    payload: {
      transactionId: 'txn-legit',
      referenceId: 'ord-payment-test',
      status: 'SUCCESS',
      amount: 200,
      currency: 'USD'
    }
  });

  const orderAfterCancelled = await repo.findById('ord-payment-test', 'tenant-corp');
  assert.strictEqual(orderAfterCancelled?.status, 'CANCELLED');

  // 4. Legitimate full payment on PENDING order marks as PAID
  const legitOrder = Order.create(
    'user-bob',
    [{ productId: 'prod-2', productName: 'Item Two', quantity: 1, unitPrice: 50 }],
    'USD',
    'ord-legit-pay',
    'tenant-corp'
  );
  await repo.save(legitOrder);

  await handler.handle({
    id: 'evt-legit',
    eventName: 'transactions.transaction_completed',
    occurredAt: new Date().toISOString(),
    tenantId: 'tenant-corp',
    payload: {
      transactionId: 'txn-legit-2',
      referenceId: 'ord-legit-pay',
      status: 'SUCCESS',
      amount: 50,
      currency: 'USD'
    }
  });

  const orderAfterLegit = await repo.findById('ord-legit-pay', 'tenant-corp');
  assert.strictEqual(orderAfterLegit?.status, 'PAID');
});
