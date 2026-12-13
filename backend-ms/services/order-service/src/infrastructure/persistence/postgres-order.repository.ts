import { IOrderRepository, ListOrdersOptions } from '../../domain/repositories/order-repository.interface.js';
import { Order, OrderItem, OrderStatus } from '../../domain/entities/order.entity.js';
import { dbPool } from '../../shared/infrastructure/database/connection-pool.js';
import { enqueueOutboxEvent, OutboxEventDraft } from '../../shared/infrastructure/messaging/outbox-publisher.js';

export class PostgresOrderRepository implements IOrderRepository {
  async findById(id: string, tenantId?: string): Promise<Order | null> {
    const tid = tenantId || 'default';
    return dbPool.withTenantContext(tid, async (client) => {
      const orderRes = await client.query(
        `SELECT id, tenant_id, user_id, status, total_amount, currency, created_at, updated_at
         FROM orders.orders
         WHERE id = $1 AND tenant_id = $2
         LIMIT 1`,
        [id, tid]
      );
      if (orderRes.rows.length === 0) return null;

      const itemsRes = await client.query(
        'SELECT id, product_id, product_name, quantity, unit_price, total_price FROM orders.order_items WHERE order_id = $1 AND tenant_id = $2',
        [id, tid]
      );

      return this.mapToDomain(orderRes.rows[0], itemsRes.rows);
    }, { readOnly: true });
  }

  async findByUserId(userId: string, tenantId?: string): Promise<Order[]> {
    const tid = tenantId || 'default';
    return dbPool.withTenantContext(tid, async (client) => {
      const ordersRes = await client.query(
        `SELECT id, tenant_id, user_id, status, total_amount, currency, created_at, updated_at
         FROM orders.orders
         WHERE user_id = $1 AND tenant_id = $2
         ORDER BY created_at DESC`,
        [userId, tid]
      );

      if (ordersRes.rows.length === 0) return [];

      const orderIds = ordersRes.rows.map(r => r.id);
      const itemsRes = await client.query(
        'SELECT id, order_id, product_id, product_name, quantity, unit_price, total_price FROM orders.order_items WHERE order_id = ANY($1) AND tenant_id = $2',
        [orderIds, tid]
      );

      const itemsByOrderId = new Map<string, any[]>();
      for (const item of itemsRes.rows) {
        const list = itemsByOrderId.get(item.order_id) || [];
        list.push(item);
        itemsByOrderId.set(item.order_id, list);
      }

      return ordersRes.rows.map(row => this.mapToDomain(row, itemsByOrderId.get(row.id) || []));
    }, { readOnly: true });
  }

  async findAll(tenantId?: string, options: ListOrdersOptions = {}): Promise<{ orders: Order[]; total: number }> {
    const tid = tenantId || 'default';
    const page = Math.max(1, options.page || 1);
    const limit = Math.max(1, Math.min(100, options.limit || 20));
    const offset = (page - 1) * limit;

    const conditions: string[] = ["tenant_id = $1"];
    const params: any[] = [tid];

    if (options.status) {
      params.push(options.status.toUpperCase());
      conditions.push(`status = $${params.length}`);
    }

    if (options.userId) {
      params.push(options.userId);
      conditions.push(`user_id = $${params.length}`);
    }

    if (options.search) {
      params.push(`%${options.search}%`);
      conditions.push(`(id ILIKE $${params.length} OR user_id ILIKE $${params.length})`);
    }

    const whereClause = conditions.join(' AND ');

    return dbPool.withTenantContext(tid, async (client) => {
      const countRes = await client.query(
        `SELECT COUNT(*) as count FROM orders.orders WHERE ${whereClause}`,
        params
      );
      const total = parseInt(countRes.rows[0]?.count || '0', 10);

      const queryParams = [...params, limit, offset];
      const limitParam = `$${params.length + 1}`;
      const offsetParam = `$${params.length + 2}`;

      const ordersRes = await client.query(
        `SELECT id, tenant_id, user_id, status, total_amount, currency, created_at, updated_at
         FROM orders.orders
         WHERE ${whereClause}
         ORDER BY created_at DESC
         LIMIT ${limitParam} OFFSET ${offsetParam}`,
        queryParams
      );

      if (ordersRes.rows.length === 0) {
        return { orders: [], total };
      }

      const orderIds = ordersRes.rows.map(r => r.id);
      const itemsRes = await client.query(
        'SELECT id, order_id, product_id, product_name, quantity, unit_price, total_price FROM orders.order_items WHERE order_id = ANY($1) AND tenant_id = $2',
        [orderIds, tid]
      );

      const itemsByOrderId = new Map<string, any[]>();
      for (const item of itemsRes.rows) {
        const list = itemsByOrderId.get(item.order_id) || [];
        list.push(item);
        itemsByOrderId.set(item.order_id, list);
      }

      const orders = ordersRes.rows.map(row => this.mapToDomain(row, itemsByOrderId.get(row.id) || []));
      return { orders, total };
    }, { readOnly: true });
  }

  async save(order: Order): Promise<void> {
    return this.saveWithOutbox(order, []);
  }

  async saveWithOutbox(order: Order, outboxEvents: OutboxEventDraft[]): Promise<void> {
    const tid = order.tenantId || 'default';
    await dbPool.withTenantContext(tid, async (client) => {
      await client.query(
        `INSERT INTO orders.orders (id, tenant_id, user_id, status, total_amount, currency, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [order.id, tid, order.userId, order.status, order.totalAmount, order.currency, order.createdAt, order.updatedAt]
      );

      for (const item of order.items) {
        await client.query(
          `INSERT INTO orders.order_items (id, tenant_id, order_id, product_id, product_name, quantity, unit_price, total_price)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [item.id, tid, order.id, item.productId, item.productName, item.quantity, item.unitPrice, item.totalPrice]
        );
      }

      for (const evt of outboxEvents) {
        await enqueueOutboxEvent(client, 'orders', { ...evt, tenantId: evt.tenantId || tid });
      }
    });
  }

  async update(order: Order): Promise<void> {
    return this.updateWithOutbox(order, []);
  }

  async updateWithOutbox(order: Order, outboxEvents: OutboxEventDraft[]): Promise<void> {
    const tid = order.tenantId || 'default';
    await dbPool.withTenantContext(tid, async (client) => {
      await client.query(
        `UPDATE orders.orders
         SET status = $2, total_amount = $3, currency = $4, updated_at = $5
         WHERE id = $1 AND tenant_id = $6`,
        [order.id, order.status, order.totalAmount, order.currency, order.updatedAt, tid]
      );

      for (const evt of outboxEvents) {
        await enqueueOutboxEvent(client, 'orders', { ...evt, tenantId: evt.tenantId || tid });
      }
    });
  }

  async delete(id: string, tenantId?: string): Promise<boolean> {
    const tid = tenantId || 'default';
    return dbPool.withTenantContext(tid, async (client) => {
      const res = await client.query(
        'DELETE FROM orders.orders WHERE id = $1 AND tenant_id = $2',
        [id, tid]
      );
      return (res.rowCount ?? 0) > 0;
    });
  }

  private mapToDomain(orderRow: any, itemRows: any[]): Order {
    const items: OrderItem[] = itemRows.map(r => ({
      id: r.id,
      productId: r.product_id,
      productName: r.product_name,
      quantity: parseInt(r.quantity, 10),
      unitPrice: parseFloat(r.unit_price),
      totalPrice: parseFloat(r.total_price)
    }));

    return Order.reconstitute(
      {
        tenantId: orderRow.tenant_id || 'default',
        userId: orderRow.user_id,
        status: orderRow.status as OrderStatus,
        items,
        totalAmount: parseFloat(orderRow.total_amount),
        currency: orderRow.currency,
        createdAt: new Date(orderRow.created_at),
        updatedAt: new Date(orderRow.updated_at)
      },
      orderRow.id
    );
  }
}
