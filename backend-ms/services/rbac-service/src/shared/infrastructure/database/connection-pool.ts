import pg from 'pg';
import { logger } from '../logger.js';
import { isProductionEnv } from '../config/secrets.config.js';

const { Pool } = pg;

export class DatabasePool {
  private static instance: DatabasePool;
  private pool: pg.Pool;

  private constructor() {
    const sslEnabled = process.env.DB_SSL === 'true';
    const rejectUnauthorized =
      process.env.DB_SSL_REJECT_UNAUTHORIZED === 'true' ||
      (isProductionEnv() && process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'false');

    this.pool = new Pool({
      host: process.env.DB_HOST || 'localhost',
      port: parseInt(process.env.DB_PORT || '5432', 10),
      database: process.env.DB_NAME || 'microservices_db',
      user: process.env.DB_USER || 'postgres',
      password: process.env.DB_PASSWORD || 'postgres',
      max: parseInt(process.env.DB_POOL_MAX || '8', 10),
      min: parseInt(process.env.DB_POOL_MIN || '1', 10),
      idleTimeoutMillis: parseInt(process.env.DB_POOL_IDLE_TIMEOUT || '15000', 10),
      connectionTimeoutMillis: parseInt(process.env.DB_POOL_CONN_TIMEOUT || '5000', 10),
      statement_timeout: parseInt(process.env.DB_STATEMENT_TIMEOUT || '10000', 10),
      ssl: sslEnabled
        ? {
            rejectUnauthorized,
            ...(process.env.DB_SSL_CA ? { ca: process.env.DB_SSL_CA.replace(/\\n/g, '\n') } : {})
          }
        : false
    });

    this.pool.on('error', (err) => {
      logger.error('Unexpected error on idle database client', err);
    });
  }

  public static getInstance(): DatabasePool {
    if (!DatabasePool.instance) {
      DatabasePool.instance = new DatabasePool();
    }
    return DatabasePool.instance;
  }

  public getPool(): pg.Pool {
    return this.pool;
  }

  public async query<T extends pg.QueryResultRow = any>(text: string, params?: any[]): Promise<pg.QueryResult<T>> {
    const start = Date.now();
    try {
      const res = await this.pool.query<T>(text, params);
      const duration = Date.now() - start;
      if (duration > 500) {
        logger.warn(`Slow query detected: ${duration}ms`, { text });
      }
      return res;
    } catch (error) {
      logger.error('Database query error', error, { text });
      throw error;
    }
  }

  /**
   * Executes database work within a transaction where PostgreSQL's session setting
   * `app.current_tenant_id` is scoped via SET LOCAL, enabling Row-Level Security (RLS)
   * and PgBouncer transaction-pooling safety.
   */
  public async withTenantContext<T>(
    tenantId: string,
    fn: (client: pg.PoolClient) => Promise<T>,
    options?: { readOnly?: boolean; statementTimeoutMs?: number }
  ): Promise<T> {
    const normalizedTenant = typeof tenantId === 'string' ? tenantId.trim() : '';
    if (!normalizedTenant) {
      throw new Error('tenantId is required for withTenantContext');
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (options?.readOnly) {
        await client.query('SET TRANSACTION READ ONLY');
      }
      if (options?.statementTimeoutMs) {
        await client.query(`SET LOCAL statement_timeout = ${Number(options.statementTimeoutMs)}`);
      }
      await client.query(`SELECT set_config('app.system_bypass', 'false', true)`);
      await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [normalizedTenant]);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Executes internal platform operations (such as OIDC state/handoff redemption,
   * outbox relays, or cross-tenant distributed job claiming) with transactional `app.system_bypass`.
   */
  public async withSystemContext<T>(
    fn: (client: pg.PoolClient) => Promise<T>,
    options?: { readOnly?: boolean; statementTimeoutMs?: number }
  ): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (options?.readOnly) {
        await client.query('SET TRANSACTION READ ONLY');
      }
      if (options?.statementTimeoutMs) {
        await client.query(`SET LOCAL statement_timeout = ${Number(options.statementTimeoutMs)}`);
      }
      await client.query(`SELECT set_config('app.system_bypass', 'true', true)`);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  public async checkHealth(): Promise<{ status: 'UP' | 'DOWN'; latencyMs: number; error?: string }> {
    const start = Date.now();
    try {
      await this.pool.query('SELECT 1');
      return { status: 'UP', latencyMs: Date.now() - start };
    } catch (err: any) {
      return { status: 'DOWN', latencyMs: Date.now() - start, error: err?.message || String(err) };
    }
  }

  public async close(): Promise<void> {
    await this.pool.end();
  }
}

export const dbPool = DatabasePool.getInstance();
