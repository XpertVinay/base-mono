import { ISearchRepository, ListSearchDocumentsOptions } from '../../domain/repositories/search-repository.interface.js';
import { SearchDocument } from '../../domain/entities/search-document.entity.js';
import { dbPool } from '../../shared/infrastructure/database/connection-pool.js';

export class PostgresSearchRepository implements ISearchRepository {
  async findById(id: string, tenantId?: string): Promise<SearchDocument | null> {
    const tid = tenantId || 'default';
    return dbPool.withTenantContext(tid, async (client) => {
      const res = await client.query(
        'SELECT id, tenant_id, document_type, title, description, metadata, created_at FROM search.search_index WHERE id = $1 AND tenant_id = $2',
        [id, tid]
      );
      if (res.rows.length === 0) return null;
      const row = res.rows[0];
      return SearchDocument.create(row.id, {
        tenantId: row.tenant_id,
        documentType: row.document_type,
        title: row.title,
        description: row.description,
        metadata: row.metadata,
        createdAt: new Date(row.created_at)
      });
    }, { readOnly: true });
  }

  async index(doc: SearchDocument): Promise<void> {
    const tid = doc.tenantId || 'default';
    await dbPool.withTenantContext(tid, async (client) => {
      await client.query(
        `INSERT INTO search.search_index (id, tenant_id, document_type, title, description, metadata, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (id) DO UPDATE
         SET document_type = EXCLUDED.document_type,
             title = EXCLUDED.title,
             description = EXCLUDED.description,
             metadata = EXCLUDED.metadata
         WHERE search.search_index.tenant_id = EXCLUDED.tenant_id`,
        [doc.id, tid, doc.documentType, doc.title, doc.description, JSON.stringify(doc.metadata || {}), doc.createdAt]
      );
    });
  }

  async search(query: string, type?: string, tenantId?: string): Promise<SearchDocument[]> {
    const tid = tenantId || 'default';
    const escapedQuery = query.replace(/[%_\\]/g, '\\$&');
    const params: any[] = [`%${escapedQuery}%`, tid];
    let sql = `SELECT id, tenant_id, document_type, title, description, metadata, created_at 
               FROM search.search_index 
               WHERE (title ILIKE $1 OR description ILIKE $1) AND tenant_id = $2`;

    if (type) {
      params.push(type.toUpperCase());
      sql += ` AND UPPER(document_type) = $${params.length}`;
    }

    sql += ' ORDER BY created_at DESC LIMIT 50';

    return dbPool.withTenantContext(tid, async (client) => {
      const res = await client.query(sql, params);
      return res.rows.map(row =>
        SearchDocument.create(row.id, {
          tenantId: row.tenant_id,
          documentType: row.document_type,
          title: row.title,
          description: row.description,
          metadata: row.metadata,
          createdAt: new Date(row.created_at)
        })
      );
    }, { readOnly: true });
  }

  async listAll(options: ListSearchDocumentsOptions = {}): Promise<{ documents: SearchDocument[]; total: number }> {
    const page = Math.max(1, options.page || 1);
    const limit = Math.max(1, Math.min(100, options.limit || 20));
    const offset = (page - 1) * limit;

    const isWildcard = options.tenantId === '*';
    const tid = options.tenantId && !isWildcard ? options.tenantId : 'default';

    const conditions: string[] = [];
    const params: any[] = [];

    if (!isWildcard) {
      params.push(tid);
      conditions.push(`tenant_id = $${params.length}`);
    }

    if (options.type) {
      params.push(options.type.toUpperCase());
      conditions.push(`UPPER(document_type) = $${params.length}`);
    }

    if (options.search) {
      const escaped = options.search.replace(/[%_\\]/g, '\\$&');
      params.push(`%${escaped}%`);
      conditions.push(`(title ILIKE $${params.length} OR description ILIKE $${params.length} OR id ILIKE $${params.length})`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const runQuery = async (client: any) => {
      const countRes = await client.query(
        `SELECT COUNT(*) as count FROM search.search_index ${whereClause}`,
        params
      );
      const total = parseInt(countRes.rows[0]?.count || '0', 10);

      const queryParams = [...params, limit, offset];
      const limitParam = `$${params.length + 1}`;
      const offsetParam = `$${params.length + 2}`;

      const res = await client.query(
        `SELECT id, tenant_id, document_type, title, description, metadata, created_at
         FROM search.search_index
         ${whereClause}
         ORDER BY created_at DESC
         LIMIT ${limitParam} OFFSET ${offsetParam}`,
        queryParams
      );

      const documents = res.rows.map((row: any) =>
        SearchDocument.create(row.id, {
          tenantId: row.tenant_id,
          documentType: row.document_type,
          title: row.title,
          description: row.description,
          metadata: row.metadata,
          createdAt: new Date(row.created_at)
        })
      );

      return { documents, total };
    };

    return isWildcard
      ? dbPool.withSystemContext(runQuery, { readOnly: true })
      : dbPool.withTenantContext(tid, runQuery, { readOnly: true });
  }

  async remove(id: string, tenantId?: string): Promise<boolean> {
    const tid = tenantId || 'default';
    return dbPool.withTenantContext(tid, async (client) => {
      const res = await client.query('DELETE FROM search.search_index WHERE id = $1 AND tenant_id = $2', [id, tid]);
      return (res.rowCount ?? 0) > 0;
    });
  }
}
