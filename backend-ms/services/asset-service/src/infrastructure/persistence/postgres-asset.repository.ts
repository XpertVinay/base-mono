import { IAssetRepository, ListAssetsOptions } from '../../domain/repositories/asset-repository.interface.js';
import { Asset } from '../../domain/entities/asset.entity.js';
import { dbPool } from '../../shared/infrastructure/database/connection-pool.js';

export class PostgresAssetRepository implements IAssetRepository {
  async findById(id: string, tenantId?: string): Promise<Asset | null> {
    const tid = tenantId || 'default';
    return dbPool.withTenantContext(tid, async (client) => {
      const res = await client.query(
        `SELECT id, tenant_id, name, mime_type, size_bytes, storage_path, owner_id, created_at, updated_at
         FROM asset.assets
         WHERE id = $1 AND tenant_id = $2
         LIMIT 1`,
        [id, tid]
      );
      if (res.rows.length === 0) return null;
      const row = res.rows[0];
      return Asset.create(
        {
          tenantId: row.tenant_id,
          name: row.name,
          mimeType: row.mime_type,
          sizeBytes: parseInt(row.size_bytes, 10),
          storagePath: row.storage_path,
          ownerId: row.owner_id,
          createdAt: new Date(row.created_at),
          updatedAt: new Date(row.updated_at)
        },
        row.id
      );
    }, { readOnly: true });
  }

  async findByOwnerId(ownerId: string, tenantId?: string): Promise<Asset[]> {
    const tid = tenantId || 'default';
    return dbPool.withTenantContext(tid, async (client) => {
      const res = await client.query(
        `SELECT id, tenant_id, name, mime_type, size_bytes, storage_path, owner_id, created_at, updated_at
         FROM asset.assets
         WHERE owner_id = $1 AND tenant_id = $2
         ORDER BY created_at DESC`,
        [ownerId, tid]
      );
      return res.rows.map(row =>
        Asset.create(
          {
            tenantId: row.tenant_id,
            name: row.name,
            mimeType: row.mime_type,
            sizeBytes: parseInt(row.size_bytes, 10),
            storagePath: row.storage_path,
            ownerId: row.owner_id,
            createdAt: new Date(row.created_at),
            updatedAt: new Date(row.updated_at)
          },
          row.id
        )
      );
    }, { readOnly: true });
  }

  async findAll(tenantId?: string, options: ListAssetsOptions = {}): Promise<{ assets: Asset[]; total: number }> {
    const tid = tenantId || 'default';
    const page = Math.max(1, options.page || 1);
    const limit = Math.max(1, Math.min(100, options.limit || 20));
    const offset = (page - 1) * limit;

    const conditions: string[] = ["tenant_id = $1"];
    const params: any[] = [tid];

    if (options.ownerId) {
      params.push(options.ownerId);
      conditions.push(`owner_id = $${params.length}`);
    }

    if (options.search) {
      params.push(`%${options.search}%`);
      conditions.push(`(name ILIKE $${params.length} OR mime_type ILIKE $${params.length})`);
    }

    const whereClause = conditions.join(' AND ');

    return dbPool.withTenantContext(tid, async (client) => {
      const countRes = await client.query(
        `SELECT COUNT(*) as count FROM asset.assets WHERE ${whereClause}`,
        params
      );
      const total = parseInt(countRes.rows[0]?.count || '0', 10);

      const queryParams = [...params, limit, offset];
      const limitParam = `$${params.length + 1}`;
      const offsetParam = `$${params.length + 2}`;

      const res = await client.query(
        `SELECT id, tenant_id, name, mime_type, size_bytes, storage_path, owner_id, created_at, updated_at
         FROM asset.assets
         WHERE ${whereClause}
         ORDER BY created_at DESC
         LIMIT ${limitParam} OFFSET ${offsetParam}`,
        queryParams
      );

      const assets = res.rows.map(row =>
        Asset.create(
          {
            tenantId: row.tenant_id,
            name: row.name,
            mimeType: row.mime_type,
            sizeBytes: parseInt(row.size_bytes, 10),
            storagePath: row.storage_path,
            ownerId: row.owner_id,
            createdAt: new Date(row.created_at),
            updatedAt: new Date(row.updated_at)
          },
          row.id
        )
      );

      return { assets, total };
    }, { readOnly: true });
  }

  async save(asset: Asset): Promise<void> {
    const tid = asset.tenantId || 'default';
    await dbPool.withTenantContext(tid, async (client) => {
      await client.query(
        `INSERT INTO asset.assets (id, tenant_id, name, mime_type, size_bytes, storage_path, owner_id, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          asset.id,
          tid,
          asset.name,
          asset.mimeType,
          asset.sizeBytes,
          asset.storagePath,
          asset.ownerId,
          asset.createdAt,
          asset.updatedAt
        ]
      );
    });
  }

  async update(asset: Asset): Promise<void> {
    const tid = asset.tenantId || 'default';
    await dbPool.withTenantContext(tid, async (client) => {
      await client.query(
        `UPDATE asset.assets
         SET name = $1, mime_type = $2, size_bytes = $3, storage_path = $4, updated_at = $5
         WHERE id = $6 AND tenant_id = $7`,
        [
          asset.name,
          asset.mimeType,
          asset.sizeBytes,
          asset.storagePath,
          asset.updatedAt,
          asset.id,
          tid
        ]
      );
    });
  }

  async delete(id: string, tenantId?: string): Promise<boolean> {
    const tid = tenantId || 'default';
    return dbPool.withTenantContext(tid, async (client) => {
      const res = await client.query(
        'DELETE FROM asset.assets WHERE id = $1 AND tenant_id = $2',
        [id, tid]
      );
      return (res.rowCount ?? 0) > 0;
    });
  }
}
