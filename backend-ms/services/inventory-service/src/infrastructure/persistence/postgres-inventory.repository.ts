import { IInventoryRepository, ListInventoryOptions } from '../../domain/repositories/inventory-repository.interface.js';
import { InventoryItem } from '../../domain/entities/inventory.entity.js';
import { dbPool } from '../../shared/infrastructure/database/connection-pool.js';

export class PostgresInventoryRepository implements IInventoryRepository {
  async findByProductId(productId: string, tenantId?: string): Promise<InventoryItem | null> {
    const tid = tenantId || 'default';
    return dbPool.withTenantContext(tid, async (client) => {
      const res = await client.query(
        `SELECT product_id, tenant_id, sku, name, unit_price, available_quantity, reserved_quantity, total_quantity, updated_at
         FROM inventory.inventory_items
         WHERE product_id = $1 AND tenant_id = $2
         LIMIT 1`,
        [productId, tid]
      );
      if (res.rows.length === 0) return null;
      return this.mapToDomain(res.rows[0]);
    }, { readOnly: true });
  }

  async findBySku(sku: string, tenantId?: string): Promise<InventoryItem | null> {
    const tid = tenantId || 'default';
    return dbPool.withTenantContext(tid, async (client) => {
      const res = await client.query(
        `SELECT product_id, tenant_id, sku, name, unit_price, available_quantity, reserved_quantity, total_quantity, updated_at
         FROM inventory.inventory_items
         WHERE sku = $1 AND tenant_id = $2
         LIMIT 1`,
        [sku, tid]
      );
      if (res.rows.length === 0) return null;
      return this.mapToDomain(res.rows[0]);
    }, { readOnly: true });
  }

  async findAll(tenantId?: string, options: ListInventoryOptions = {}): Promise<{ items: InventoryItem[]; total: number }> {
    const tid = tenantId || 'default';
    const page = Math.max(1, options.page || 1);
    const limit = Math.max(1, Math.min(100, options.limit || 20));
    const offset = (page - 1) * limit;

    const conditions: string[] = ["tenant_id = $1"];
    const params: any[] = [tid];

    if (options.search) {
      params.push(`%${options.search}%`);
      conditions.push(`(sku ILIKE $${params.length} OR product_id ILIKE $${params.length} OR COALESCE(name, '') ILIKE $${params.length})`);
    }

    if (options.lowStock) {
      conditions.push('available_quantity <= 10');
    }

    const whereClause = conditions.join(' AND ');

    return dbPool.withTenantContext(tid, async (client) => {
      const countRes = await client.query(
        `SELECT COUNT(*) as count FROM inventory.inventory_items WHERE ${whereClause}`,
        params
      );
      const total = parseInt(countRes.rows[0]?.count || '0', 10);

      const queryParams = [...params, limit, offset];
      const limitParam = `$${params.length + 1}`;
      const offsetParam = `$${params.length + 2}`;

      const res = await client.query(
        `SELECT product_id, tenant_id, sku, name, unit_price, available_quantity, reserved_quantity, total_quantity, updated_at
         FROM inventory.inventory_items
         WHERE ${whereClause}
         ORDER BY updated_at DESC
         LIMIT ${limitParam} OFFSET ${offsetParam}`,
        queryParams
      );

      const items = res.rows.map(row => this.mapToDomain(row));
      return { items, total };
    }, { readOnly: true });
  }

  async reserveAtomic(productId: string, quantity: number, tenantId?: string): Promise<InventoryItem | null> {
    const tid = tenantId || 'default';
    return dbPool.withTenantContext(tid, async (client) => {
      const res = await client.query(
        `UPDATE inventory.inventory_items
         SET available_quantity = available_quantity - $2,
             reserved_quantity = reserved_quantity + $2,
             updated_at = NOW()
         WHERE product_id = $1 AND tenant_id = $3 AND available_quantity >= $2
         RETURNING product_id, tenant_id, sku, name, unit_price, available_quantity, reserved_quantity, total_quantity, updated_at`,
        [productId, quantity, tid]
      );
      if (res.rows.length === 0) return null;
      return this.mapToDomain(res.rows[0]);
    });
  }

  async releaseAtomic(productId: string, quantity: number, tenantId?: string): Promise<InventoryItem | null> {
    const tid = tenantId || 'default';
    return dbPool.withTenantContext(tid, async (client) => {
      const res = await client.query(
        `UPDATE inventory.inventory_items
         SET available_quantity = available_quantity + LEAST(reserved_quantity, $2),
             reserved_quantity = reserved_quantity - LEAST(reserved_quantity, $2),
             updated_at = NOW()
         WHERE product_id = $1 AND tenant_id = $3 AND reserved_quantity > 0
         RETURNING product_id, tenant_id, sku, name, unit_price, available_quantity, reserved_quantity, total_quantity, updated_at`,
        [productId, quantity, tid]
      );
      if (res.rows.length === 0) return null;
      return this.mapToDomain(res.rows[0]);
    });
  }

  /**
   * Reserves multiple products atomically in deterministic productId order inside a single transaction.
   * Prevents multi-item deadlocks and automatically rolls back if any item lacks stock.
   */
  async reserveBatchAtomic(
    items: Array<{ productId: string; quantity: number }>,
    tenantId?: string
  ): Promise<boolean> {
    if (items.length === 0) return true;
    const tid = tenantId || 'default';
    const sorted = [...items].sort((a, b) => a.productId.localeCompare(b.productId));

    try {
      return await dbPool.withTenantContext(tid, async (client) => {
        for (const item of sorted) {
          const res = await client.query(
            `UPDATE inventory.inventory_items
             SET available_quantity = available_quantity - $2,
                 reserved_quantity = reserved_quantity + $2,
                 updated_at = NOW()
             WHERE product_id = $1 AND tenant_id = $3 AND available_quantity >= $2`,
            [item.productId, item.quantity, tid]
          );
          if ((res.rowCount ?? 0) === 0) {
            throw new Error(`Insufficient stock for '${item.productId}'`);
          }
        }
        return true;
      });
    } catch {
      return false;
    }
  }

  async releaseBatchAtomic(
    items: Array<{ productId: string; quantity: number }>,
    tenantId?: string
  ): Promise<boolean> {
    if (items.length === 0) return true;
    const tid = tenantId || 'default';
    const sorted = [...items].sort((a, b) => a.productId.localeCompare(b.productId));

    return dbPool.withTenantContext(tid, async (client) => {
      for (const item of sorted) {
        await client.query(
          `UPDATE inventory.inventory_items
           SET available_quantity = available_quantity + LEAST(reserved_quantity, $2),
               reserved_quantity = reserved_quantity - LEAST(reserved_quantity, $2),
               updated_at = NOW()
           WHERE product_id = $1 AND tenant_id = $3 AND reserved_quantity > 0`,
          [item.productId, item.quantity, tid]
        );
      }
      return true;
    });
  }

  async save(item: InventoryItem): Promise<void> {
    const tid = item.tenantId || 'default';
    await dbPool.withTenantContext(tid, async (client) => {
      await client.query(
        `INSERT INTO inventory.inventory_items (product_id, tenant_id, sku, name, unit_price, available_quantity, reserved_quantity, total_quantity, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (product_id) DO UPDATE
         SET available_quantity = EXCLUDED.available_quantity,
             reserved_quantity = EXCLUDED.reserved_quantity,
             total_quantity = EXCLUDED.total_quantity,
             updated_at = EXCLUDED.updated_at,
             sku = EXCLUDED.sku,
             name = COALESCE(EXCLUDED.name, inventory.inventory_items.name),
             unit_price = COALESCE(EXCLUDED.unit_price, inventory.inventory_items.unit_price)
         WHERE inventory.inventory_items.tenant_id = EXCLUDED.tenant_id`,
        [
          item.productId,
          tid,
          item.sku,
          item.name || item.sku,
          item.unitPrice,
          item.availableQuantity,
          item.reservedQuantity,
          item.totalQuantity,
          item.updatedAt
        ]
      );
    });
  }

  async update(item: InventoryItem): Promise<void> {
    const tid = item.tenantId || 'default';
    await dbPool.withTenantContext(tid, async (client) => {
      await client.query(
        `UPDATE inventory.inventory_items
         SET available_quantity = $3, reserved_quantity = $4, total_quantity = $5, updated_at = $6, sku = $7,
             name = COALESCE($8, name), unit_price = COALESCE($9, unit_price)
         WHERE product_id = $1 AND tenant_id = $2`,
        [
          item.productId,
          tid,
          item.availableQuantity,
          item.reservedQuantity,
          item.totalQuantity,
          item.updatedAt,
          item.sku,
          item.name ?? null,
          item.unitPrice
        ]
      );
    });
  }

  async delete(productId: string, tenantId?: string): Promise<boolean> {
    const tid = tenantId || 'default';
    return dbPool.withTenantContext(tid, async (client) => {
      const res = await client.query(
        'DELETE FROM inventory.inventory_items WHERE product_id = $1 AND tenant_id = $2',
        [productId, tid]
      );
      return (res.rowCount ?? 0) > 0;
    });
  }

  private mapToDomain(row: any): InventoryItem {
    return InventoryItem.create(row.product_id, {
      tenantId: row.tenant_id || 'default',
      sku: row.sku,
      name: row.name ?? undefined,
      unitPrice: row.unit_price !== undefined && row.unit_price !== null ? parseFloat(row.unit_price) : 0,
      availableQuantity: parseInt(row.available_quantity, 10),
      reservedQuantity: parseInt(row.reserved_quantity, 10),
      totalQuantity: parseInt(row.total_quantity, 10),
      updatedAt: new Date(row.updated_at)
    });
  }
}
