import crypto from 'node:crypto';
import type pg from 'pg';
import { dbPool } from '../database/connection-pool.js';
import { logger } from '../logger.js';
import { DomainIntegrationEvent, rabbitmq } from './rabbitmq.service.js';

const SAFE_SCHEMA_NAME = /^[a-z_][a-z0-9_]*$/;

function assertSafeSchema(schema: string): string {
  const trimmed = schema.trim();
  if (!SAFE_SCHEMA_NAME.test(trimmed)) {
    throw new Error(`Invalid database schema identifier: ${schema}`);
  }
  return trimmed;
}

export interface OutboxEventDraft<T = any> {
  id?: string;
  tenantId?: string;
  aggregateId: string;
  routingKey: string;
  eventName: string;
  payload: T;
  version?: number;
}

/**
 * Inserts an integration event into `<schema>.outbox_events` inside the active transaction,
 * guaranteeing atomicity with domain state persistence.
 */
export async function enqueueOutboxEvent<T = any>(
  client: pg.PoolClient,
  schema: string,
  draft: OutboxEventDraft<T>
): Promise<string> {
  const safeSchema = assertSafeSchema(schema);
  const id = draft.id || crypto.randomUUID();
  const tenantId = draft.tenantId || 'default';
  const version = draft.version ?? 1;

  await client.query(
    `INSERT INTO ${safeSchema}.outbox_events (
      id, tenant_id, aggregate_id, routing_key, event_name, payload, version, status, next_attempt_at
    ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, 'PENDING', CURRENT_TIMESTAMP)`,
    [id, tenantId, draft.aggregateId, draft.routingKey, draft.eventName, JSON.stringify(draft.payload), version]
  );

  return id;
}

/**
 * Persists an outbox event safely in its own tenant-scoped transaction when the caller
 * is outside an aggregate repository transaction (e.g., side-effect notifications).
 */
export async function recordOutboxEventStandalone<T = any>(
  schema: string,
  draft: OutboxEventDraft<T>
): Promise<string> {
  const tid = draft.tenantId || 'default';
  return dbPool.withTenantContext(tid, async (client) => enqueueOutboxEvent(client, schema, { ...draft, tenantId: tid }));
}

/**
 * Idempotently records a consumed RabbitMQ event inside `<schema>.processed_events`.
 * Returns `true` if this consumer owns processing of the event; `false` if duplicate.
 */
export async function claimIdempotentEvent(
  client: pg.PoolClient,
  schema: string,
  event: Pick<DomainIntegrationEvent, 'id' | 'tenantId' | 'eventName'>
): Promise<boolean> {
  const safeSchema = assertSafeSchema(schema);
  const tid = event.tenantId || 'default';
  const res = await client.query(
    `INSERT INTO ${safeSchema}.processed_events (event_id, tenant_id, event_name)
     VALUES ($1, $2, $3)
     ON CONFLICT (event_id) DO NOTHING
     RETURNING event_id`,
    [event.id, tid, event.eventName]
  );
  return res.rows.length > 0;
}

interface ClaimedOutboxRow {
  id: string;
  tenant_id: string;
  aggregate_id: string;
  routing_key: string;
  event_name: string;
  payload: any;
  version: number;
  attempts: number;
  created_at: Date;
}

export class OutboxRelayWorker {
  private readonly safeSchema: string;
  private readonly pollIntervalMs: number;
  private readonly batchSize: number;
  private readonly maxAttempts: number;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private flushing = false;

  constructor(
    schema: string,
    options: { pollIntervalMs?: number; batchSize?: number; maxAttempts?: number } = {}
  ) {
    this.safeSchema = assertSafeSchema(schema);
    this.pollIntervalMs = options.pollIntervalMs ?? parseInt(process.env.OUTBOX_POLL_INTERVAL_MS || '2000', 10);
    this.batchSize = options.batchSize ?? parseInt(process.env.OUTBOX_BATCH_SIZE || '25', 10);
    this.maxAttempts = options.maxAttempts ?? parseInt(process.env.OUTBOX_MAX_ATTEMPTS || '6', 10);
  }

  public start(): void {
    if (this.running || process.env.OUTBOX_RELAY_ENABLED === 'false') return;
    this.running = true;
    this.timer = setInterval(() => {
      void this.flushOnce().catch((err) => {
        logger.warn(`Outbox relay error (${this.safeSchema})`, { error: err?.message || String(err) });
      });
    }, this.pollIntervalMs);
    this.timer.unref();
    logger.info(`Outbox relay worker started for schema '${this.safeSchema}'`);
  }

  public async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public async flushOnce(): Promise<number> {
    if (this.flushing || !rabbitmq.isConnected()) return 0;
    this.flushing = true;
    let publishedCount = 0;

    try {
      const rows = await dbPool.withSystemContext<ClaimedOutboxRow[]>(async (client) => {
        const res = await client.query<ClaimedOutboxRow>(
          `WITH due AS (
             SELECT id
             FROM ${this.safeSchema}.outbox_events
             WHERE status IN ('PENDING', 'FAILED')
               AND attempts < $1
               AND next_attempt_at <= NOW()
             ORDER BY created_at ASC
             FOR UPDATE SKIP LOCKED
             LIMIT $2
           )
           UPDATE ${this.safeSchema}.outbox_events o
           SET next_attempt_at = NOW() + interval '30 seconds'
           FROM due
           WHERE o.id = due.id
           RETURNING o.id, o.tenant_id, o.aggregate_id, o.routing_key, o.event_name, o.payload, o.version, o.attempts, o.created_at`,
          [this.maxAttempts, this.batchSize]
        );
        return res.rows;
      });

      for (const row of rows) {
        const parsedPayload = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
        const confirmed = await rabbitmq.publishConfirmed(row.routing_key, {
          id: row.id,
          eventName: row.event_name,
          aggregateId: row.aggregate_id,
          occurredAt: new Date(row.created_at).toISOString(),
          payload: parsedPayload,
          version: Number(row.version || 1),
          tenantId: row.tenant_id || 'default'
        });

        await dbPool.withSystemContext(async (client) => {
          if (confirmed) {
            await client.query(
              `UPDATE ${this.safeSchema}.outbox_events
               SET status = 'PUBLISHED', published_at = NOW(), last_error = NULL
               WHERE id = $1`,
              [row.id]
            );
            publishedCount++;
          } else {
            const nextAttempts = Number(row.attempts || 0) + 1;
            const status = nextAttempts >= this.maxAttempts ? 'DEAD_LETTER' : 'FAILED';
            const backoffSeconds = Math.min(300, Math.pow(2, nextAttempts) * 2);
            await client.query(
              `UPDATE ${this.safeSchema}.outbox_events
               SET status = $2,
                   attempts = $3,
                   next_attempt_at = NOW() + make_interval(secs => $4),
                   last_error = $5
               WHERE id = $1`,
              [row.id, status, nextAttempts, backoffSeconds, 'RabbitMQ publish confirm failed']
            );
          }
        });
      }
    } finally {
      this.flushing = false;
    }

    return publishedCount;
  }
}
