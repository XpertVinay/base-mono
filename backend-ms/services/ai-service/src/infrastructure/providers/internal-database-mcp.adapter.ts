import pg from 'pg';
import { IInternalDatabasePort } from '../../application/ports/internal-services.port.js';
import { McpCallResult, McpToolSpec } from '../../application/ports/mcp-client.port.js';
import { IMcpProviderAdapter, ProviderExecutionContext } from '../../application/ports/provider-adapter.port.js';
import { McpProvider } from '../../domain/entities/mcp-provider.entity.js';
import { SqlSafetyValidator } from '../../domain/value-objects/sql-safety.js';
import { dbPool } from '../../shared/infrastructure/database/connection-pool.js';
import { isProductionEnv } from '../../shared/infrastructure/config/secrets.config.js';

export function getAllowedInternalSchemas(): string[] {
  const raw =
    process.env.MCP_INTERNAL_DB_ALLOWED_SCHEMAS ||
    'orders,inventory,transactions,search,notification,asset,audit,app_config,scheduler,ai';
  return raw
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(s => Boolean(s) && s !== 'iam');
}

const SENSITIVE_TABLES_PATTERN = /\b(?:iam\b|users\b|credentials\b|passwords\b|tokens\b|sessions\b|api_keys\b)/i;

let readOnlyPool: pg.Pool | null = null;

function getReadOnlyPool(): pg.Pool | null {
  if (!process.env.MCP_DB_USER) {
    return null;
  }
  if (!readOnlyPool) {
    const sslEnabled = (process.env.MCP_DB_SSL || process.env.DB_SSL) === 'true';
    readOnlyPool = new pg.Pool({
      host: process.env.MCP_DB_HOST || process.env.DB_HOST || 'localhost',
      port: parseInt(process.env.MCP_DB_PORT || process.env.DB_PORT || '5432', 10),
      database: process.env.MCP_DB_NAME || process.env.DB_NAME || 'microservices_db',
      user: process.env.MCP_DB_USER,
      password: process.env.MCP_DB_PASSWORD || process.env.DB_PASSWORD || 'postgres',
      max: parseInt(process.env.MCP_DB_POOL_MAX || '4', 10),
      idleTimeoutMillis: 15000,
      connectionTimeoutMillis: 5000,
      statement_timeout: 5000,
      ssl: sslEnabled
        ? { rejectUnauthorized: isProductionEnv() && process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'false' }
        : false
    });
  }
  return readOnlyPool;
}

async function withMcpTenantReadOnly<T>(
  tenantId: string,
  fn: (client: pg.PoolClient) => Promise<T>
): Promise<T> {
  const dedicatedPool = getReadOnlyPool();
  if (!dedicatedPool) {
    return dbPool.withTenantContext(tenantId || 'default', fn, { readOnly: true, statementTimeoutMs: 5000 });
  }
  const client = await dedicatedPool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    await client.query('SET LOCAL statement_timeout = 5000');
    await client.query(`SELECT set_config('app.system_bypass', 'false', true)`);
    await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [tenantId || 'default']);
    const res = await fn(client);
    await client.query('COMMIT');
    return res;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export class PostgresInternalDatabaseGateway implements IInternalDatabasePort {
  async listTables(tenantId: string, schema?: string): Promise<Array<{ schema: string; table: string; type: string }>> {
    const allowed = getAllowedInternalSchemas();
    const targetSchemas = schema ? [schema.toLowerCase()].filter(s => allowed.includes(s)) : allowed;
    if (targetSchemas.length === 0) {
      throw new Error(`Requested schema '${schema}' is not in MCP_INTERNAL_DB_ALLOWED_SCHEMAS`);
    }

    return withMcpTenantReadOnly(tenantId, async (client) => {
      const res = await client.query(
        `SELECT table_schema, table_name, table_type
         FROM information_schema.tables
         WHERE table_schema = ANY($1::text[])
         ORDER BY table_schema, table_name`,
        [targetSchemas]
      );
      return res.rows.map(r => ({
        schema: r.table_schema,
        table: r.table_name,
        type: r.table_type
      }));
    });
  }

  async describeTable(
    schema: string,
    table: string
  ): Promise<Array<{ column: string; dataType: string; nullable: boolean }>> {
    const allowed = getAllowedInternalSchemas();
    if (!allowed.includes(schema.toLowerCase())) {
      throw new Error(`Schema '${schema}' is not in MCP_INTERNAL_DB_ALLOWED_SCHEMAS`);
    }

    return withMcpTenantReadOnly('default', async (client) => {
      const res = await client.query(
        `SELECT column_name, data_type, is_nullable
         FROM information_schema.columns
         WHERE table_schema = $1 AND table_name = $2
         ORDER BY ordinal_position`,
        [schema.toLowerCase(), table]
      );
      return res.rows.map(r => ({
        column: r.column_name,
        dataType: r.data_type,
        nullable: r.is_nullable === 'YES'
      }));
    });
  }

  async executeReadOnlyQuery(
    tenantId: string,
    sql: string,
    params: any[] = []
  ): Promise<{ rows: Record<string, any>[]; rowCount: number; fields: string[]; executedSql: string }> {
    if (SENSITIVE_TABLES_PATTERN.test(sql)) {
      throw new Error("Access to 'iam' schema and sensitive credential tables is blocked");
    }

    const allowed = getAllowedInternalSchemas();
    const validation = SqlSafetyValidator.validateReadOnlyQuery(sql, {
      maxLimit: 100,
      allowedSchemas: allowed
    });
    if (!validation.valid || !validation.sanitizedSql) {
      throw new Error(validation.reason || 'Invalid read-only SQL query');
    }

    const executedSql = validation.sanitizedSql;
    return withMcpTenantReadOnly(tenantId, async client => {
      const result = await client.query(executedSql, params);
      return {
        rows: result.rows,
        rowCount: result.rowCount || result.rows.length,
        fields: result.fields.map(f => f.name),
        executedSql
      };
    });
  }
}

export class InternalDatabaseMcpAdapter implements IMcpProviderAdapter {
  readonly adapterId = 'internal-database-mcp-adapter';

  constructor(private readonly dbGateway: IInternalDatabasePort) {}

  supports(provider: McpProvider): boolean {
    return provider.category === 'DATABASE' && provider.transportType === 'INTERNAL';
  }

  async healthCheck(ctx: ProviderExecutionContext): Promise<{ healthy: boolean; details?: Record<string, any> }> {
    try {
      const tables = await this.dbGateway.listTables(ctx.tenantId);
      return { healthy: true, details: { tableCount: tables.length, allowedSchemas: getAllowedInternalSchemas() } };
    } catch (err: any) {
      return { healthy: false, details: { error: err.message } };
    }
  }

  async listTools(): Promise<McpToolSpec[]> {
    return [
      {
        name: 'list_tables',
        description: 'List internal microservice PostgreSQL tables available for read-only service queries.',
        inputSchema: {
          type: 'object',
          properties: {
            schema: { type: 'string', description: 'Optional schema filter (e.g., orders, inventory, iam)' }
          }
        }
      },
      {
        name: 'describe_table',
        description: 'Inspect columns and data types for a table in an allowed internal schema.',
        inputSchema: {
          type: 'object',
          properties: {
            schema: { type: 'string' },
            table: { type: 'string' }
          },
          required: ['schema', 'table']
        }
      },
      {
        name: 'query_readonly',
        description:
          'Execute a tenant-scoped, read-only SQL SELECT query against internal microservice schemas (capped at 100 rows).',
        inputSchema: {
          type: 'object',
          properties: {
            sql: { type: 'string', description: 'Read-only SELECT or WITH query' },
            params: { type: 'array', items: {}, description: 'Optional positional parameters ($1, $2, ...)' }
          },
          required: ['sql']
        }
      }
    ];
  }

  async callTool(ctx: ProviderExecutionContext, toolName: string, args: Record<string, any>): Promise<McpCallResult> {
    if (ctx.actorRole && ctx.actorRole !== 'SUPER_ADMIN' && ctx.actorRole !== 'ADMIN') {
      throw new Error('Access denied: internal-database tools require SUPER_ADMIN or ADMIN role');
    }

    if (toolName === 'list_tables') {
      const tables = await this.dbGateway.listTables(ctx.tenantId, args.schema);
      return {
        isError: false,
        content: [{ type: 'json', data: tables }],
        structuredContent: { count: tables.length, tables }
      };
    }

    if (toolName === 'describe_table') {
      const columns = await this.dbGateway.describeTable(args.schema, args.table);
      return {
        isError: false,
        content: [{ type: 'json', data: columns }],
        structuredContent: { schema: args.schema, table: args.table, columns }
      };
    }

    if (toolName === 'query_readonly') {
      const result = await this.dbGateway.executeReadOnlyQuery(ctx.tenantId, args.sql, args.params || []);
      return {
        isError: false,
        content: [{ type: 'json', data: result.rows }],
        structuredContent: result
      };
    }

    throw new Error(`Unknown internal database tool '${toolName}'`);
  }
}

